"""Fixtures. Tests run on real Postgres: the server in TEST_DATABASE_URL, or an embedded one.

Every test builds its own organization, so tests share one database without cleaning up, and
rows of other tests stand in for other tenants.
"""

import asyncio
import os
import shutil
import tempfile
from collections.abc import AsyncIterator, Iterator
from pathlib import Path

import asyncpg
import pytest

_DATA = tempfile.mkdtemp(prefix="oa-test-")
os.environ |= {
    "OA_DATA_DIR": _DATA,
    "OA_SECRET_KEY": "test-secret-key",
    "OA_INLINE_WORKER": "false",
    "OA_PUBLIC_URL": "http://test",
}


def pytest_unconfigure() -> None:
    """Remove the files of these tests, which take 10 MB and more in each process."""
    shutil.rmtree(_DATA, ignore_errors=True)


async def _create_database(server_url: str, name: str) -> None:
    connection = await asyncpg.connect(server_url)
    try:
        await connection.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
        await connection.execute(f'CREATE DATABASE "{name}"')
    finally:
        await connection.close()


async def _drop_database(server_url: str, name: str) -> None:
    connection = await asyncpg.connect(server_url)
    try:
        await connection.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
    finally:
        await connection.close()


@pytest.fixture(scope="session")
def server_url(tmp_path_factory: pytest.TempPathFactory) -> Iterator[str]:
    """Return the address of a Postgres server, shared by all test processes."""
    if url := os.environ.get("TEST_DATABASE_URL"):
        yield url
        return
    import pixeltable_pgserver as pgserver

    shared = tmp_path_factory.getbasetemp()
    if "PYTEST_XDIST_WORKER" in os.environ:
        shared = shared.parent
    yield pgserver.get_server(Path(shared) / "postgres").get_uri()


@pytest.fixture(scope="session", autouse=True)
async def database(server_url: str) -> AsyncIterator[str]:
    """Create this process's own database with every table in it."""
    name = f"oa_test_{os.getpid()}"
    await _create_database(server_url, name)
    head, _, query = server_url.partition("?")
    url = f"{head.rsplit('/', 1)[0]}/{name}" + (f"?{query}" if query else "")
    os.environ["DATABASE_URL"] = url

    from sqlalchemy import text

    from openannotate_server.config import reload
    from openannotate_server.db import engine
    from openannotate_server.models import Base

    reload()
    async with engine().begin() as connection:
        await connection.execute(text("CREATE EXTENSION IF NOT EXISTS vector"))
        await connection.run_sync(Base.metadata.create_all)
    yield url
    await engine().dispose()
    await asyncio.shield(_drop_database(server_url, name))


@pytest.fixture(scope="session")
def app(database: str):
    from openannotate_server.app import create_app

    return create_app()


@pytest.fixture
async def world(app):
    """An organization of its own, with helpers to fill it."""
    from tests.world import World

    async with World(app) as made:
        yield made


@pytest.fixture
async def empty_installation(server_url: str, monkeypatch) -> AsyncIterator[None]:
    """Point this process at a database of its own that has tables and nothing in them."""
    from sqlalchemy import text

    from openannotate_server import config, db
    from openannotate_server.models import Base

    async def forget_engine() -> None:
        await db.engine().dispose()
        db.engine.cache_clear()
        db._factory.cache_clear()
        config.reload()

    name = f"oa_empty_{os.getpid()}"
    await _create_database(server_url, name)
    head, _, query = server_url.partition("?")
    url = f"{head.rsplit('/', 1)[0]}/{name}" + (f"?{query}" if query else "")
    with monkeypatch.context() as changed:
        changed.setenv("DATABASE_URL", url)
        await forget_engine()
        async with db.engine().begin() as connection:
            await connection.execute(text("CREATE EXTENSION IF NOT EXISTS vector"))
            await connection.run_sync(Base.metadata.create_all)
        yield
    await forget_engine()
    await _drop_database(server_url, name)
