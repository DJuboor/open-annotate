"""Running in a Space of Hugging Face.

A Space is one container behind a proxy. Four things are different there, and all of them are
decided here, only when the variables that every Space has are set:

    - huggingface.co shows the app in a frame. So that site may frame it, and the cookie of a
      session works in a frame of another site. Everywhere else nobody may, and it does not.
    - A Space hands out an OpenID Connect client, with which people sign in with their account at
      Hugging Face. Whoever made the Space is its owner. Others need an invitation, unless the
      settings let everybody in.
    - Its disk is empty after every restart. A storage bucket mounted at /data keeps what is in it.
    - A bucket only takes files that are written from beginning to end, which no database can work
      with. Postgres therefore runs on the disk, and the bucket gets a copy of it every minute.
"""

import logging
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

from fastapi import Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.config import cfg_get
from openannotate_server.models import Organization, SsoConnection, new_id
from openannotate_server.security import decrypt, encrypt

log = logging.getLogger(__name__)
HUB = "https://huggingface.co"
BUCKET = Path("/data")
_DISK = Path("~/openannotate")
_COPY = "database.dump"
_COPY_SECONDS = 60


def is_here() -> bool:
    """Return whether this process runs in a Space."""
    return bool(os.environ.get("SPACE_ID") and os.environ.get("SPACE_HOST"))


def keeps_data() -> bool:
    """Return whether a storage bucket is mounted that this process may write to."""
    return BUCKET.is_mount() and os.access(BUCKET, os.W_OK)


def use_settings() -> None:
    """Fill in the settings that follow from the Space, unless somebody chose them."""
    if not is_here():
        return
    # A Space with a domain of its own lists that as well, after a comma.
    host = os.environ["SPACE_HOST"].partition(",")[0]
    os.environ.setdefault("OA_PUBLIC_URL", f"https://{host}")
    os.environ["OA_DATA_DIR"] = str(BUCKET if keeps_data() else _DISK.expanduser())
    # Believe the proxy, and nobody before it, about the address of a visitor.
    os.environ.setdefault(
        "FORWARDED_ALLOW_IPS", "127.0.0.1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10"
    )


# --- In a frame of huggingface.co ----------------------------------------------------------


def frame_ancestors() -> str:
    """Return who may show the app in a frame, as a content security policy says it."""
    return f"frame-ancestors 'self' {HUB}" if is_here() else "frame-ancestors 'self'"


def cookie_scope() -> dict[str, Any]:
    """Return with which requests browsers send the cookie of a session."""
    from_a_frame = is_here()
    is_secure = str(cfg_get("server", "public_url")).startswith("https://")
    return {"samesite": "none" if from_a_frame else "lax", "secure": from_a_frame or is_secure}


def repeat_cookie_for_frames(response: Response) -> None:
    """Set the cookie that was just set, or deleted, a second time for the frame it is used in.

    Browsers that keep sites apart drop the first one in a frame, and take the second. Safari
    loses the second one in the tab that a frame opens for signing in. That another site makes
    requests with either of them is refused by `auth.reject_other_origins`.
    """
    if is_here():  # Python has the attribute from 3.14 on
        name, value = response.raw_headers[-1]
        response.raw_headers.append((name, value + b"; Partitioned"))


# --- Signing in with Hugging Face ----------------------------------------------------------


def _client() -> tuple[str, str, str | None] | None:
    """Return issuer, id and secret of the client that a Space with `hf_oauth: true` has."""
    client_id = os.environ.get("OAUTH_CLIENT_ID")
    if not is_here() or not client_id:
        return None
    issuer = os.environ.get("OPENID_PROVIDER_URL") or HUB
    return issuer, client_id, os.environ.get("OAUTH_CLIENT_SECRET") or None


async def connection_of(db: AsyncSession) -> SsoConnection | None:
    """Return the connection to Hugging Face, or None where there is none."""
    client = _client()
    if client is None:
        return None
    return await db.scalar(
        select(SsoConnection)
        .where(SsoConnection.protocol == "oidc", SsoConnection.config["issuer"].astext == client[0])
        .order_by(SsoConnection.id)
        .limit(1)
    )


def is_maker(connection: SsoConnection, subject: str) -> bool:
    """Return whether somebody whom Hugging Face vouches for made this Space."""
    client = _client()
    if client is None or connection.config.get("issuer") != client[0]:
        return False
    return subject == os.environ.get("SPACE_CREATOR_USER_ID")


async def connect_sign_in(db: AsyncSession) -> None:
    """Let people sign in with Hugging Face, from the first start on. Commits."""
    client = _client()
    if client is None:
        return
    issuer, client_id, secret = client
    row = await connection_of(db)
    if row is None:
        org_id = await db.scalar(
            select(Organization.id)
            .where(Organization.deleted_at.is_(None))
            .order_by(Organization.id)
            .limit(1)
        )
        if org_id is None:
            org_id = new_id()
            name = os.environ.get("SPACE_AUTHOR_NAME") or "My organization"
            db.add(Organization(id=org_id, name=name, slug="space"))
            await db.flush()
        row = SsoConnection(org_id=org_id, name="Hugging Face", protocol="oidc", default_role="")
        db.add(row)
    config = {"issuer": issuer, "client_id": client_id}
    if row.config != config:
        row.config, row.tested_at = config, None
    if secret is None or row.secret is None or decrypt(row.secret) != secret:
        row.secret = encrypt(secret) if secret else None
    await db.commit()


# --- The database, and its copy in the bucket ----------------------------------------------


def database_folder() -> Path | None:
    """Return where Postgres has to run when the folder for the data cannot hold it."""
    if not is_here() or not keeps_data():
        return None
    folder = _DISK.expanduser() / "postgres"
    folder.parent.mkdir(parents=True, exist_ok=True)
    return folder


class Copies:
    """The copy of an embedded database in the bucket, made again whenever something changed."""

    def __init__(self, server: Any, folder: Path = BUCKET) -> None:
        self._server, self._copy = server, folder / _COPY
        self._changes = ""  # the count when the last copy was made
        self._lock = threading.Lock()

    def _run(self, program: str, *arguments: str) -> str:
        command = [str(self._server.bin_path / program), *arguments, self._server.get_uri()]
        done = subprocess.run(command, capture_output=True, text=True, check=False)  # noqa: S603
        if done.returncode:
            raise RuntimeError(f"{program}: {done.stderr.strip()[-1000:]}")
        return done.stdout

    def _ask(self, question: str) -> str:
        return self._run("psql", "--no-psqlrc", "--tuples-only", "--no-align", "-c", question)

    def bring_back(self) -> None:
        """Fill a new database with the copy.

        Raises:
            SystemExit: If that fails. Going on would replace the copy with an empty database.
        """
        is_new = not self._ask("SELECT to_regclass('organizations')").strip()
        if not is_new or not self._copy.exists():
            return
        log.info("reading the copy of the database in %s", self._copy)
        try:
            options = ("--single-transaction", "--exit-on-error", "--no-owner")
            command = [str(self._server.bin_path / "pg_restore"), *options]
            command += ["--dbname", self._server.get_uri(), str(self._copy)]
            subprocess.run(command, capture_output=True, text=True, check=True)  # noqa: S603
        except subprocess.CalledProcessError as exc:
            raise SystemExit(
                f"The copy of the database, {self._copy}, cannot be read: {exc.stderr[-1000:]}\n"
                "Nothing was changed. Put an older copy in its place, or move it away to begin "
                "with an empty installation."
            ) from exc

    def make(self) -> None:
        """Copy the database now, unless nothing changed since the last time."""
        with self._lock:
            # How many transactions wrote something. The statistics of Postgres come too late.
            changes = self._ask("SELECT pg_snapshot_xmax(pg_current_snapshot())").strip()
            if changes == self._changes:
                return
            # pg_dump goes back to the beginning of its file, which only works on the disk.
            local = self._server.pgdata.parent / _COPY
            self._run("pg_dump", "--format=custom", "--compress=1", f"--file={local}")
            part = self._copy.with_name(f"{_COPY}.part")
            shutil.copyfile(local, part)
            local.unlink()
            part.replace(self._copy)
            self._changes = changes

    def make_safely(self) -> None:
        """Copy the database now. If that fails, the log says so and the older copy stays."""
        try:
            self.make()
        except (OSError, RuntimeError) as exc:
            log.error("the database could not be copied to %s: %s", self._copy, exc)

    def keep_making(self) -> None:
        """Copy the database every minute from now on, in the background."""

        def work() -> None:
            while True:
                started = time.monotonic()
                self.make_safely()
                took = time.monotonic() - started
                time.sleep(max(_COPY_SECONDS, 10 * took))  # a large one is copied less often

        threading.Thread(target=work, daemon=True, name="copy-database").start()
