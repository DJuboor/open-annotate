"""A real Postgres inside data_dir, for trying the app and for single-machine installs."""

import contextlib
import os
import shutil
import warnings
from typing import Any

from openannotate_server import spaces
from openannotate_server.config import cfg_get, data_dir, reload


def ensure_database() -> Any:
    """Start the embedded Postgres unless DATABASE_URL names a server.

    Returns the server, which stops with this process, or None. Call this before anything reads
    the database settings.
    """
    if cfg_get("database", "url"):
        return None
    with warnings.catch_warnings():
        # In a container there is often no folder for sockets, and /tmp is as good.
        warnings.simplefilter("ignore")
        import pixeltable_pgserver as pgserver
        from pixeltable_pgserver.utils import PostmasterInfo

    folder = spaces.database_folder() or data_dir() / "postgres"
    # Whoever stops the first start leaves half a database, in which nothing was stored yet.
    unfinished = folder.with_name("postgres-is-being-made")
    if unfinished.exists():
        shutil.rmtree(folder, ignore_errors=True)
    elif not folder.exists():
        unfinished.touch()
    try:
        server = pgserver.get_server(folder)
    except KeyboardInterrupt:
        # Postgres runs on by itself when this comes while it starts: take hold of it, to stop it.
        postgres = PostmasterInfo.read_from_pgdata(folder)
        if postgres and postgres.is_running():
            with contextlib.suppress(Exception):
                pgserver.get_server(folder).cleanup()
        raise
    unfinished.unlink(missing_ok=True)
    os.environ["DATABASE_URL"] = server.get_uri()
    reload()
    return server
