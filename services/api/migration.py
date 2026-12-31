"""Write the migration for what changed in models.py: just migration "What changes".

People have data in their tables, so a migration that was released never changes. This adds one
after the last, with an empty database of its own. Read it before you commit it: Alembic takes a
column with a new name for one that goes and another that comes, and does not know what to put into
a new one.
"""

import asyncio
import sys
import tempfile
from pathlib import Path

import pixeltable_pgserver as pgserver
from alembic import command
from alembic.script import ScriptDirectory
from sqlalchemy import Connection
from sqlalchemy.ext.asyncio import create_async_engine

from openannotate_server.migrate import alembic_config


def _add(connection: Connection, what: str) -> None:
    config = alembic_config(connection)
    command.upgrade(config, "head")
    last = int(ScriptDirectory.from_config(config).get_current_head() or 0)
    command.revision(config, what, autogenerate=True, rev_id=f"{last + 1:04d}")


async def _write(address: str, what: str) -> None:
    engine = create_async_engine(address.replace("://", "+asyncpg://", 1))
    try:
        async with engine.connect() as connection:
            await connection.run_sync(_add, what)
    finally:
        await engine.dispose()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder:
        server = pgserver.get_server(Path(folder) / "postgres")
        try:
            asyncio.run(_write(server.get_uri(), sys.argv[1]))
        finally:
            server.cleanup()
