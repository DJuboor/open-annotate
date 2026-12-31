"""Buckets that organizations connect: trying them out, looking into them, explaining errors.

Reading items from a bucket is the job of storage.py.
"""

import asyncio
import json
import logging
import re
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import httpx
import obstore
from cryptography.fernet import InvalidToken
from obstore.exceptions import BaseError, PermissionDeniedError, UnauthenticatedError
from pydantic import Field
from sqlalchemy import func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.config import cfg_get, data_dir
from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.items import media_type_of
from openannotate_server.models import Dataset, Organization, StorageConnection
from openannotate_server.net import BLOCKED, UNREACHABLE, check_url
from openannotate_server.queue import periodic
from openannotate_server.schemas import Out
from openannotate_server.storage import (
    SCHEMES,
    Place,
    link,
    open_connection,
    opens_in_bucket,
    own,
    store_file,
)

log = logging.getLogger(__name__)

# Somebody is waiting for the answer, so give up early and hardly try again.
_LIMITS = {"seconds": 10, "retries": 1}
_SECONDS = 20
_ENTRIES = 1000
_COPIED_TOGETHER = 16


class StorageCheck(Out):
    """Whether a connection works, step by step."""

    can_list: bool
    can_read: bool
    sample_url: str | None = Field(description="Load this in the browser to check CORS")
    cors_rule: str | None = Field(
        None, description="What to paste into the bucket's settings when the sample does not load"
    )
    error: str | None = Field(description="What is wrong and what to do about it")
    wrong_place: bool = Field(
        False, description="It is about where the bucket is, and not about who may read it"
    )


class StoredFile(Out):
    """A file in a bucket. The path starts below the prefix of the connection."""

    path: str
    size: int
    modified_at: datetime


class Listing(Out):
    """One folder of a bucket. Paths start below the prefix of the connection."""

    folders: list[str]
    files: list[StoredFile]
    truncated: bool = Field(description="The folder holds more than is shown")


# --- Explaining errors -------------------------------------------------------------------

LIST, READ = "list", "read"
# What providers call an error, and what to do about it.
_ADVICE = {
    BLOCKED: "The store sends requests on to an address that this installation does not connect to",
    "InvalidAccessKeyId": "The store does not know this access key. Check the access key ID",
    "SignatureDoesNotMatch": "The secret access key is wrong. Enter it again",
    "RequestTimeTooSkewed": "The clock of this server is wrong. Correct it and try again",
    "NoSuchBucket": "There is no bucket named {bucket!r}. Check the name and the region",
    "ContainerNotFound": "There is no container named {bucket!r} in this storage account",
    "Azure credential provider": "The account key or SAS token is not complete. Copy it again",
    "AuthenticationFailed": "The account key is wrong, or the SAS token has expired",
    "AuthorizationFailure": "The storage account refuses this server. Check its firewall and "
    "that the SAS token allows this server's address",
    "invalid_grant": "Google does not accept this service account key. It may have been deleted",
}
_ABOUT_PLACE = {BLOCKED, "NoSuchBucket", "ContainerNotFound"}
_REFUSED = {
    ("s3", LIST): "The key may not list the bucket. Allow s3:ListBucket on arn:aws:s3:::{bucket}",
    ("s3", READ): "The key can list the bucket but not read files. Allow s3:GetObject on "
    "arn:aws:s3:::{bucket}/{prefix}*",
    ("gcs", LIST): "The service account may not list the bucket. Give it the role Storage "
    "Object Viewer on {bucket}",
    ("gcs", READ): "The service account can list the bucket but not read files. Give it the "
    "role Storage Object Viewer on {bucket}",
    ("azure", LIST): "The credentials may not list the container. Give the SAS token the List "
    "permission, or the identity the role Storage Blob Data Reader",
    ("azure", READ): "The credentials can list the container but not read files. Give the SAS "
    "token the Read permission, or the identity the role Storage Blob Data Reader",
}


def explain(exc: Exception, connection: StorageConnection, step: str) -> str:
    """Return what somebody can do about an error of a store."""
    return _explained(exc, connection, step)[0]


def _explained(exc: Exception, connection: StorageConnection, step: str) -> tuple[str, bool]:
    """Return what to do about an error, and whether it is about where the bucket is.

    The answer of the store itself is left out, except for its code and message: the endpoint is
    an address that somebody typed, so anything may answer there.
    """
    said = str(exc)
    names = {"bucket": connection.bucket, "prefix": connection.prefix}
    if region := re.search(r"expecting '([\w-]+)'", said):
        return f"The bucket is in another region. Set the region to {region[1]}", True
    if "PermanentRedirect" in said or "without LOCATION" in said or "status code: 301" in said:
        return "The bucket is in another region. Set the region it was created in", True
    for code, advice in _ADVICE.items():
        if code in said:
            return advice.format(**names), code in _ABOUT_PLACE
    refused = isinstance(exc, PermissionDeniedError | UnauthenticatedError | PermissionError)
    if refused or re.search(r"status code: 40[13]", said):  # listing has no error of its own
        return _REFUSED[connection.provider, step].format(**names), False
    if isinstance(exc, FileNotFoundError):
        return f"The store found nothing at {connection.bucket!r}. Check the name", True
    if isinstance(exc, TimeoutError) or UNREACHABLE in said or "error sending request" in said:
        host = urlsplit(connection.endpoint_url or "").netloc or "The store"
        return f"{host} cannot be reached from this server. Check the address and the network", True
    message = re.search(r"<Message>([^<]{1,200})", said)
    code = re.search(r"<Code>(\w{1,60})", said)
    if message or code:
        answer = message[1] if message else code[1]  # type: ignore[index]
        return f"The store answered: {answer}", False
    return "The store gave an answer that makes no sense. Check the provider and the address", True


class _WrongPlace(LookupError):
    """There is nothing at the address of a connection."""


@asynccontextmanager
async def _opened(connection: StorageConnection) -> AsyncIterator[Place]:
    """Open a bucket for somebody who waits.

    Raises:
        LookupError: If the connection cannot be used, with a message for people.
        TimeoutError: If the block takes too long.
    """
    if connection.endpoint_url:
        try:
            await check_url(connection.endpoint_url)
        except httpx.ConnectError as exc:
            raise _WrongPlace(str(exc)) from exc
    try:
        place = open_connection(connection, **_LIMITS)
    except (BaseError, ValueError, InvalidToken) as exc:  # invalid when the secret key changed
        raise LookupError("The stored credentials cannot be used. Enter them again") from exc
    async with asyncio.timeout(_SECONDS):
        yield place


# --- Trying a connection -----------------------------------------------------------------


def cors_rule(provider: str) -> str:
    """Return the setting that lets browsers load files from a bucket into this app."""
    url = urlsplit(str(cfg_get("server", "public_url")))
    origin = f"{url.scheme}://{url.netloc}"
    exposed = ["Content-Length", "Content-Range", "ETag"]
    if provider == "s3":
        rule: Any = [
            {
                "AllowedOrigins": [origin],
                "AllowedMethods": ["GET", "HEAD"],
                "AllowedHeaders": ["*"],
                "ExposeHeaders": exposed,
                "MaxAgeSeconds": 3600,
            }
        ]
    elif provider == "gcs":
        rule = [
            {
                "origin": [origin],
                "method": ["GET", "HEAD"],
                "responseHeader": [*exposed, "Content-Type", "Range"],
                "maxAgeSeconds": 3600,
            }
        ]
    else:
        rule = {
            "allowedOrigins": [origin],
            "allowedMethods": ["GET", "HEAD"],
            "allowedHeaders": ["*"],
            "exposedHeaders": exposed,
            "maxAgeInSeconds": 3600,
        }
    return json.dumps(rule, indent=2)


async def check(connection: StorageConnection) -> StorageCheck:
    """List a bucket and read the start of one file, and say what to do if that fails."""
    result = StorageCheck(can_list=False, can_read=False, sample_url=None, error=None)
    try:
        async with _opened(connection) as place:
            found = await _first_files(place, connection.prefix, 100)
            result.can_list = True
            files = [f["path"] for f in found if f["size"]]
            if not files:
                where = f"under {connection.prefix!r}" if connection.prefix else "in it"
                result.error = f"The bucket can be listed, but there are no files {where}"
                result.wrong_place = True
                return result
            # One from the bucket itself, if there is one, because the browser needs its permission.
            sample = max(files, key=lambda path: opens_in_bucket(place, path))
            await obstore.get_range_async(place.store, sample, start=0, length=1)
            result.can_read = True
            result.sample_url = await link(place, sample)
            result.cors_rule = cors_rule(connection.provider) if place.direct else None
    except LookupError as exc:
        result.error, result.wrong_place = str(exc), isinstance(exc, _WrongPlace)
    except (BaseError, OSError, ValueError) as exc:
        step = READ if result.can_list else LIST
        result.error, result.wrong_place = _explained(exc, connection, step)
    return result


async def _first_files(place: Place, folder: str, count: int) -> Sequence[Any]:
    """Return the first files below a folder, however deep they are."""
    async for chunk in obstore.list(place.store, prefix=folder or None, chunk_size=count):
        return chunk
    return []


async def own_problem() -> str | None:
    """Return what is wrong with the bucket in OA_STORAGE_URL, or None when it can be listed."""
    if not cfg_get("storage", "url"):
        return None
    try:
        store = own()
    except (BaseError, RuntimeError) as exc:  # such as a file of credentials that is not there
        return str(exc).partition("\n")[0]
    url = urlsplit(str(cfg_get("storage", "url")))
    bucket = StorageConnection(
        provider=SCHEMES[url.scheme],
        bucket=url.netloc,
        prefix="",
        endpoint_url=cfg_get("storage", "endpoint_url"),
    )
    try:
        async with asyncio.timeout(_SECONDS):
            await _first_files(store, "", 1)
    except (BaseError, OSError, ValueError) as exc:
        return explain(exc, bucket, LIST)
    return None


def files_kept_here() -> Path | None:
    """Return the folder with files from before OA_STORAGE_URL was set, if there are any."""
    folder = data_dir() / "files"
    if not cfg_get("storage", "url") or not any(p.is_file() for p in folder.rglob("*")):
        return None
    return folder


async def copy_files(folder: Path) -> tuple[int, int]:
    """Copy the files of a folder into the bucket in OA_STORAGE_URL, except those it has.

    Returns:
        How many were copied, and how many the bucket had already.
    """
    sizes = {f["path"]: f["size"] async for some in obstore.list(own().store) for f in some}
    keys = {p.relative_to(folder).as_posix(): p for p in folder.rglob("*") if p.is_file()}
    missing = [key for key, file in keys.items() if sizes.get(key) != file.stat().st_size]
    waiting = enumerate(missing, 1)

    async def copy() -> None:
        for n, key in waiting:
            await store_file(key, keys[key], media_type_of(key) or "application/octet-stream")
            if n % 1000 == 0:
                log.info("%s of %s files copied", f"{n:,}", f"{len(missing):,}")

    await asyncio.gather(*(copy() for _ in range(_COPIED_TOGETHER)))
    return len(missing), len(keys) - len(missing)


BROWSERS = "Browsers cannot load files from it. Open it to see how to allow that"
_TRY_AGAIN = timedelta(days=1)


async def remember(db: AsyncSession, connection: StorageConnection, problem: str | None) -> None:
    """Keep what is wrong with a bucket, or that it works, for the list of buckets. Commits.

    An answer about settings that somebody has changed since is dropped.
    """
    await db.execute(
        update(StorageConnection)
        .where(
            StorageConnection.id == connection.id,
            StorageConnection.updated_at == connection.updated_at,
        )
        # Named here, so that it stays: open clients of the bucket are kept until it changes.
        .values(
            checked_at=datetime.now(UTC), problem=problem, updated_at=StorageConnection.updated_at
        )
        .execution_options(synchronize_session=False)
    )
    await db.commit()


async def check_again(connection: StorageConnection) -> None:
    """Try a bucket without anybody waiting for the answer, and keep it."""
    problem = (await check(connection)).error
    if problem is None and connection.problem == BROWSERS:
        problem = BROWSERS  # only a browser can tell
    async with session() as db:
        await remember(db, connection, problem)


@periodic(timedelta(hours=1))
async def check_in_use() -> None:
    """Try each bucket that datasets read from once a day, so that people hear when it stops."""
    async with session() as db:
        due = await db.scalars(
            select(StorageConnection)
            .join(Organization, Organization.id == StorageConnection.org_id)
            .where(
                Organization.deleted_at.is_(None),
                StorageConnection.id.in_(
                    select(Dataset.connection_id).where(Dataset.deleted_at.is_(None))
                ),
                or_(
                    StorageConnection.checked_at.is_(None),
                    StorageConnection.checked_at < func.now() - _TRY_AGAIN,
                ),
            )
        )
        connections = due.all()
    for connection in connections:
        await check_again(connection)


# --- Looking into a bucket ---------------------------------------------------------------


async def browse(connection: StorageConnection, path: str) -> Listing:
    """List one folder.

    Raises:
        Problem: If the store refuses, or the path is not a folder below the prefix.
    """
    parts = [part for part in path.split("/") if part]
    if ".." in parts or "." in parts:
        raise Problem(422, "bad_path", "The path must be a folder below the prefix")
    folder = connection.prefix + "".join(f"{part}/" for part in parts)
    try:
        async with _opened(connection) as place:
            return await _list_folder(place, folder, connection.prefix)
    except LookupError as exc:
        raise Problem(422, "storage_failed", str(exc)) from exc
    except (BaseError, OSError, ValueError) as exc:
        raise Problem(422, "storage_failed", explain(exc, connection, LIST)) from exc


async def _list_folder(place: Place, folder: str, prefix: str) -> Listing:
    files = await _first_files(place, folder, _ENTRIES + 1)
    names = [f["path"].removeprefix(folder) for f in files]
    direct = [f for f, name in zip(files, names, strict=True) if "/" not in name]
    folders = {name.split("/")[0] for name in names if "/" in name}
    truncated = len(files) > _ENTRIES
    if truncated and folders:
        # The first folder alone may fill what was read. Stores can skip what is inside folders,
        # but only for the whole folder at once, which takes too long when it has many files.
        try:
            async with asyncio.timeout(_SECONDS / 2):
                found = await obstore.list_with_delimiter_async(place.store, prefix=folder)
        except TimeoutError:
            pass
        else:
            direct = list(found["objects"])
            folders = {name.rstrip("/").split("/")[-1] for name in found["common_prefixes"]}
            truncated = len(direct) + len(folders) > _ENTRIES
    below = folder.removeprefix(prefix)
    shown = sorted(folders)[:_ENTRIES]
    # Some tools mark a folder with an empty file of the same name.
    direct = [f for f in direct if f["size"] or f["path"].removeprefix(folder) not in folders]
    direct = [f for f in direct if f"{f['path']}/" != folder]
    return Listing(
        folders=[below + name for name in shown],
        files=[
            StoredFile(
                path=f["path"].removeprefix(prefix), size=f["size"], modified_at=f["last_modified"]
            )
            for f in direct[: _ENTRIES - len(shown)]
        ],
        truncated=truncated,
    )
