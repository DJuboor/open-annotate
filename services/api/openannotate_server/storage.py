"""Files on local disk or in a bucket, behind one interface, reached through links that expire.

An item's uri says where its file is:
    upload://key           this installation's own storage
    s3://bucket/key        a bucket the organization connected; also gs:// and az://
    https://host/path      a public address that browsers open directly

Browsers load files from the bucket itself through presigned links. Local files, and buckets
that browsers cannot reach, are streamed by the app instead, through links it signs.
"""

import contextlib
import json
import re
import time
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import timedelta
from functools import cache
from pathlib import Path, PurePosixPath
from typing import Any
from urllib.parse import quote, urlsplit

import obstore
from obstore.store import AzureStore, GCSStore, LocalStore, ObjectStore, S3Store

from openannotate_server.config import cfg_get, data_dir
from openannotate_server.models import StorageConnection
from openannotate_server.net import checking_proxy
from openannotate_server.security import decrypt, sign, verify_signature

SCHEMES = {"s3": "s3", "gs": "gcs", "az": "azure"}
OWN = "own"
UPLOADS = "upload://"

_RANGE = re.compile(r"bytes=(\d*)-(\d*)$")
# Names that are the same in an address. For others, such as those with a space, obstore signs the
# address and Azure expects the signature of the name, so it answers 403.
_PLAIN = re.compile(r"[A-Za-z0-9._~/-]*")
# Links signed with the credentials of a cloud role stop working when those do. They are renewed
# five minutes before that, so a link that is given out for this long still has three.
_TEMPORARY_SECONDS = 120


@dataclass(frozen=True)
class Place:
    """Somewhere files live: this installation's own storage, or an organization's bucket."""

    id: str
    store: ObjectStore
    direct: bool  # browsers can be sent to the bucket itself
    # The links given out lately, and until when each is given out again.
    links: dict[str, tuple[str, float]] = field(default_factory=dict, repr=False)


def _fixed(provider: str, credentials: dict[str, str]) -> Callable[[], Any] | None:
    """Return stored credentials in the form that keeps those of this machine out of it.

    A key given as plain configuration is mixed with the environment, so the session token of
    the machine's own role would be sent along with it.
    """
    if provider == "s3":
        key = {k: credentials[k] for k in ("access_key_id", "secret_access_key")}
        return lambda: key | {"token": None, "expires_at": None}
    if provider == "azure":
        name = "account_key" if credentials.get("account_key") else "sas_token"
        secret = {"access_key" if name == "account_key" else "sas_token": credentials[name]}
        return lambda: secret | {"expires_at": None}
    return None


def _open(
    provider: str,
    bucket: str,
    *,
    prefix: str | None = None,
    region: str | None = None,
    endpoint_url: str | None = None,
    credentials: dict[str, str] | None = None,
    typed: bool = False,
    seconds: int = 60,
    retries: int = 5,
) -> ObjectStore:
    """Open a bucket.

    Args:
        provider: s3, gcs or azure.
        bucket: The name of the bucket or container.
        prefix: A folder that every key is relative to.
        region: Where an S3 bucket is.
        endpoint_url: The address of a store that is not the provider's own.
        credentials: Without them, those of the environment or the machine are used.
        typed: Whether a user typed the endpoint, so connections to it have to be checked.
        seconds: How long one request may take.
        retries: How often a request is tried again.
    """
    config: dict[str, Any] = {}
    client: dict[str, Any] = {"timeout": f"{seconds}s"}
    if endpoint_url:
        client["allow_http"] = endpoint_url.startswith("http://")
        if typed:
            client |= {"proxy_url": checking_proxy(), "pool_max_idle_per_host": "0"}
    shared: dict[str, Any] = {
        "prefix": prefix or None,
        "client_options": client,
        "retry_config": {"max_retries": retries},
    }
    if credentials and (provide := _fixed(provider, credentials)):
        shared["credential_provider"] = provide
    if provider == "s3":
        if region:
            config["region"] = region
        if endpoint_url:
            config |= {"endpoint": endpoint_url, "virtual_hosted_style_request": "false"}
        return S3Store(bucket, config=config, **shared)
    if provider == "gcs":
        if credentials:
            config["service_account_key"] = credentials["service_account_key"]
        return GCSStore(bucket, config=config, **shared)
    if provider == "azure":
        if credentials:
            config["account_name"] = credentials["account_name"]
        if endpoint_url:
            config["endpoint"] = endpoint_url
        return AzureStore(bucket, config=config, **shared)
    raise ValueError(f"unknown storage provider {provider!r}")


@cache
def own() -> Place:
    """Return this installation's own storage, where uploads, thumbnails and exports go."""
    url = cfg_get("storage", "url")
    if not url:
        root = data_dir() / "files"
        root.mkdir(exist_ok=True)
        return Place(OWN, LocalStore(prefix=root), direct=False)
    parts = urlsplit(str(url))
    if parts.scheme not in SCHEMES:
        raise RuntimeError(f"OA_STORAGE_URL must start with s3://, gs:// or az://, not {url!r}")
    store = _open(
        SCHEMES[parts.scheme],
        parts.netloc,
        prefix=parts.path.strip("/"),
        region=cfg_get("storage", "region"),
        endpoint_url=cfg_get("storage", "endpoint_url"),
    )
    return Place(OWN, store, direct=not cfg_get("storage", "proxy"))


def open_connection(connection: StorageConnection, **limits: int) -> Place:
    """Open an organization's bucket. The limits are the seconds and retries of _open.

    Raises:
        LookupError: If it has no credentials and may not use those of this machine.
    """
    if connection.credentials is None and not cfg_get("storage", "ambient_credentials"):
        raise LookupError(f"The storage connection {connection.name!r} has no credentials")
    credentials = json.loads(decrypt(connection.credentials)) if connection.credentials else {}
    store = _open(
        connection.provider,
        connection.bucket,
        region=connection.region,
        endpoint_url=connection.endpoint_url,
        credentials=credentials,
        typed=True,
        **limits,
    )
    # Azure cannot make links from a SAS token, and the token itself opens more than one file.
    can_sign = "sas_token" not in credentials
    return Place(str(connection.id), store, direct=can_sign and not connection.proxy)


_connected: dict[uuid.UUID, tuple[object, Place]] = {}


def connected(connection: StorageConnection) -> Place:
    """Return an organization's bucket. The client is kept until the connection changes.

    Raises:
        LookupError: If it has no credentials and may not use those of this machine.
    """
    cached = _connected.get(connection.id)
    if cached and cached[0] == connection.updated_at:
        return cached[1]
    place = open_connection(connection)
    _connected[connection.id] = (connection.updated_at, place)
    return place


def locate(uri: str, connection: StorageConnection | None) -> tuple[Place, str] | None:
    """Return the place and key a uri points at, or None for a public address.

    Raises:
        LookupError: If the uri lies outside the connection, so it must not be read with it.
    """
    scheme, _, rest = uri.partition("://")
    if scheme in ("http", "https"):
        return None
    if scheme == "upload":
        return own(), rest
    bucket, _, key = rest.partition("/")
    if (
        connection is None
        or SCHEMES.get(scheme) != connection.provider
        or bucket != connection.bucket
        or not key.startswith(connection.prefix)
        or ".." in key.split("/")
    ):
        raise LookupError(
            f"This dataset is not connected to the bucket of {uri}. Connect it in Settings, "
            "Storage, and choose it in the dataset, under Add data"
        )
    return connected(connection), key


def upload_key(*owner: uuid.UUID | str, filename: str) -> str:
    """Return a fresh key for a file, kept apart by owner and readable by people."""
    name = PurePosixPath(filename.replace("\\", "/")).name
    name = re.sub(r"[\x00-\x1f\x7f]", "", name).strip()
    if name in ("", ".", ".."):
        name = "file"
    # Disks allow 255 bytes for a name. The end stays, because it tells what the file is.
    name = name.encode(errors="replace")[-200:].decode(errors="ignore")
    return "/".join([*map(str, owner), uuid.uuid4().hex, name])


def is_upload_of(org_id: uuid.UUID, uri: str) -> bool:
    """Return whether a uri is a file in this installation's storage that an organization owns."""
    return uri.startswith(f"{UPLOADS}{org_id}/") and ".." not in uri.split("/")


def upload_headers(media_type: str | None) -> dict[str, str]:
    """Return the headers to send with a file that is put into this installation's storage."""
    headers = {"Content-Type": media_type} if media_type else {}
    if isinstance(own().store, AzureStore):
        headers["x-ms-blob-type"] = "BlockBlob"
    return headers


def writing() -> dict[str, int]:
    """Return how to write to this installation's own storage.

    A folder gets every file from beginning to end. Several parts at once are no faster there, and
    a storage bucket that is mounted as a folder refuses them.
    """
    return {"max_concurrency": 1} if isinstance(own().store, LocalStore) else {}


async def store_file(key: str, file: Path | bytes, media_type: str) -> None:
    """Copy a file, or what is in one, into this installation's own storage."""
    store = own().store
    # Buckets send files to browsers themselves, so they need to know the type.
    attributes = None if isinstance(store, LocalStore) else {"Content-Type": media_type}
    await obstore.put_async(store, key, file, attributes=attributes, **writing())


async def delete_files(keys: Sequence[str]) -> None:
    """Delete files from this installation's own storage. Those that are gone already are fine."""
    store = own().store
    if not isinstance(store, LocalStore):
        await obstore.delete_async(store, list(keys))
        return
    for key in keys:  # given a list, a missing file would keep the ones after it
        with contextlib.suppress(FileNotFoundError):
            await obstore.delete_async(store, key)


def _window() -> tuple[int, int]:
    """Return when links issued now expire, and how long that is at most.

    Links issued in the same period are identical, so browsers can cache what they load.
    """
    period = int(cfg_get("storage", "link_seconds"))
    return (int(time.time()) // period + 2) * period, 2 * period


def opens_in_bucket(place: Place, key: str) -> bool:
    """Return whether a browser gets this file from the bucket itself, and not through the app."""
    if isinstance(place.store, AzureStore) and not _PLAIN.fullmatch(key):
        return False
    return place.direct


async def link(place: Place, key: str, *, method: str = "GET") -> str:
    """Return a link to a file that works without signing in, until it expires."""
    expires, seconds = _window()
    if not opens_in_bucket(place, key):
        signature = sign("file", f"{method}\n{place.id}\n{key}\n{expires}")
        # Ad blockers stop files with names like summer_300x250.jpg, and look for the dot.
        path = "%2E".join(quote(key).rsplit(".", 1))
        return f"/files/{place.id}/{path}?e={expires}&s={signature}"
    if method != "GET":  # nobody loads the same upload twice
        return await obstore.sign_async(place.store, method, key, timedelta(seconds=seconds))  # type: ignore[arg-type]
    now = time.time()
    url, reused_until = place.links.get(key, ("", 0))
    if now < reused_until:
        return url
    url = await obstore.sign_async(place.store, method, key, timedelta(seconds=seconds))  # type: ignore[arg-type]
    if len(place.links) > 50_000:
        place.links.clear()
    is_temporary = "X-Amz-Security-Token=" in url
    place.links[key] = (url, now + _TEMPORARY_SECONDS if is_temporary else expires - seconds / 2)
    return url


async def item_link(uri: str, connection: StorageConnection | None) -> str:
    """Return a link to an item's file.

    Raises:
        LookupError: If the uri lies outside the connection.
    """
    found = locate(uri, connection)
    return uri if found is None else await link(*found)


def link_is_valid(method: str, place_id: str, key: str, expires: int, signature: str) -> bool:
    """Check a link this installation signed."""
    message = f"{method}\n{place_id}\n{key}\n{expires}"
    return expires > time.time() and verify_signature("file", message, signature)


def requested_range(header: str | None, size: int) -> tuple[int, int] | None:
    """Return the half-open byte range a request asks for, or None for the whole file.

    Raises:
        ValueError: If the range lies outside the file.
    """
    match = _RANGE.match(header or "")
    if match is None or match.groups() == ("", ""):
        return None
    first, last = match.groups()
    if first == "":
        start, end = max(size - int(last), 0), size
    else:
        start, end = int(first), min(int(last) + 1 if last else size, size)
    if start >= end:
        raise ValueError("Range outside the file")
    return start, end
