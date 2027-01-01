"""Reading the file of an item, wherever it is, and the two ways in which that can fail."""

import asyncio
import contextlib
import hashlib
import re
import secrets
import tempfile
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass, field
from functools import partial
from pathlib import Path, PurePosixPath
from typing import Any
from urllib.parse import urlsplit

import httpx
import obstore
from obstore.exceptions import BaseError, PermissionDeniedError, UnauthenticatedError
from obstore.store import LocalStore, ObjectStore

from openannotate_server import net
from openannotate_server.config import cfg_get
from openannotate_server.models import StorageConnection
from openannotate_server.storage import Place, locate, requested_range

_NAMES = {
    "image/jpeg": "JPEG",
    "image/jp2": "JPEG 2000",
    "image/svg+xml": "SVG",
    "image/vnd.adobe.photoshop": "PSD",
    "video/quicktime": "MOV",
    "video/x-matroska": "MKV",
    "video/x-msvideo": "AVI",
    "audio/mpeg": "MP3",
    "audio/x-wav": "WAV",
    "audio/x-aiff": "AIFF",
    "application/x-las": "LAS or LAZ file",
    "application/x-kitti-points": "point cloud",
    "application/x-edf": "EDF file",
    "application/x-wfdb": "WFDB record",
    "application/dicom": "DICOM file",
    "application/x-nifti": "NIfTI file",
    "text/plain": "text file",
    "text/html": "web page",
    "message/rfc822": "mail",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "Word file",
    "application/vnd.oasis.opendocument.text": "OpenDocument text",
}
_CHUNK = 1024 * 1024

# The status, the headers and the content that answer a request for a file or a part of it.
_Answer = tuple[int, dict[str, str], AsyncIterator[Any]]


class Unreadable(Exception):
    """This file cannot be processed, whenever one tries. The message is shown to people."""


class Unreachable(Exception):
    """The file could not be fetched right now; it is worth trying again."""


@dataclass
class Measured:
    """What was found in a file: values for columns of Item, and files to store for others."""

    values: dict[str, Any]
    files: dict[str, Path] = field(default_factory=dict)


def name_of(media_type: str) -> str:
    """Return what people call a type of file: "JPEG" for image/jpeg."""
    if name := _NAMES.get(media_type):
        return name
    kind, _, name = media_type.partition("/")
    name = name.removeprefix("x-")
    if name.isalnum() and len(name) <= 4:
        return name.upper()
    return "file" if kind == "application" else f"{kind} file"


def unreadable(media_type: str) -> Unreadable:
    """Return the error for a file that is not what its name says, or is damaged."""
    return Unreadable(f"This is not a readable {name_of(media_type)}")


def checksum_of(path: Path) -> str:
    """Return the SHA-256 of a file."""
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


@contextlib.contextmanager
def _storage_errors() -> Iterator[None]:
    """Turn the errors of a bucket into ones that say what to do."""
    try:
        yield
    except FileNotFoundError as exc:
        raise Unreadable("This file is no longer in storage. Upload it again") from exc
    except (PermissionDeniedError, UnauthenticatedError) as exc:
        raise Unreadable(
            "The bucket does not let the server read this file. Check the storage connection"
        ) from exc
    except BaseError as exc:
        raise Unreachable("The bucket of this file could not be reached") from exc


@contextlib.asynccontextmanager
async def _get(
    client: httpx.AsyncClient, url: str, **headers: str
) -> AsyncIterator[httpx.Response]:
    """Request a public file, without the compression that would hide its size."""
    host = urlsplit(url).hostname
    try:
        async with client.stream(
            "GET", url, headers={"Accept-Encoding": "identity"} | headers
        ) as r:
            if r.status_code == 429 or r.status_code >= 500:
                raise Unreachable(f"{host} answered with error {r.status_code}")
            if r.status_code >= 400:
                raise Unreadable(f"{host} does not give out this file (error {r.status_code})")
            yield r
    except net.Blocked as exc:
        raise Unreadable(str(exc)) from exc
    except (httpx.HTTPError, httpx.InvalidURL) as exc:
        raise Unreachable(f"{host} could not be reached") from exc


def _client() -> httpx.AsyncClient:
    return net.client(seconds=30, follow_redirects=True)


@contextlib.asynccontextmanager
async def _from_web(
    client: httpx.AsyncClient, url: str, wanted: str | None
) -> AsyncIterator[_Answer]:
    """Answer a request for a public file, or for the range of its bytes that is wanted."""
    async with _get(client, url, **({"Range": wanted} if wanted else {})) as found:
        names = ("content-length", "content-range", "accept-ranges")
        headers = {name: found.headers[name] for name in names if name in found.headers}
        yield found.status_code, headers, found.aiter_raw()


@contextlib.asynccontextmanager
async def _from_bucket(store: ObjectStore, key: str, wanted: str | None) -> AsyncIterator[_Answer]:
    """Answer a request for a file in a bucket, or for the range of its bytes that is wanted."""
    with _storage_errors():
        size = (await obstore.head_async(store, key))["size"]
        part = requested_range(wanted, size)
        start, end = part or (0, size)
        headers = {"accept-ranges": "bytes", "content-length": str(end - start)}
        if part:
            headers["content-range"] = f"bytes {start}-{end - 1}/{size}"
        found = await obstore.get_async(store, key, options={"range": (start, end)})
        yield 206 if part else 200, headers, found.stream(min_chunk_size=_CHUNK)


@contextlib.asynccontextmanager
async def _relay(
    fetch: Callable[[str | None], AbstractAsyncContextManager[_Answer]],
) -> AsyncIterator[str]:
    """Offer a file at an address on this machine, for programs of their own.

    ffmpeg would follow redirects into the private network. Through here, each of its requests is
    checked by net.py like any other. It also needs no link to a bucket, which not all can make.
    """
    path = f"/{secrets.token_urlsafe()}"

    async def answer(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            request = (await reader.readuntil(b"\r\n\r\n")).decode("latin-1")
            if request.split(" ")[1] != path:
                return
            wanted = re.search(r"^range: *(\S+)", request, re.IGNORECASE | re.MULTILINE)
            async with fetch(wanted[1] if wanted else None) as (status, headers, chunks):
                head = [f"HTTP/1.1 {status} OK", "Connection: close"]
                head += [f"{name}: {value}" for name, value in headers.items()]
                if writer.is_closing():  # ffmpeg hangs up to read on elsewhere in a video
                    return
                writer.write("\r\n".join([*head, "", ""]).encode("latin-1"))
                async for chunk in chunks:
                    if writer.is_closing():
                        return
                    writer.write(chunk)
                    await writer.drain()
        except (Unreadable, Unreachable, ValueError, ConnectionError, asyncio.IncompleteReadError):
            pass  # the program sees the connection end, which is all it can understand
        finally:
            writer.close()

    async with await asyncio.start_server(answer, "127.0.0.1", 0) as server:
        yield f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}{path}"


class Source:
    """The file of an item in own storage, in a connected bucket, or at a public address."""

    def __init__(self, uri: str, connection: StorageConnection | None) -> None:
        self._uri = uri
        self._place: Place | None = None
        self._key = ""
        try:
            if found := locate(uri, connection):
                self._place, self._key = found
        except LookupError as exc:
            raise Unreadable(str(exc)) from exc

    def _local_path(self) -> Path | None:
        """Return the path of a file that is on this machine already."""
        if self._place is None or not isinstance(self._place.store, LocalStore):
            return None
        path = Path(str(self._place.store.prefix)) / self._key
        if not path.is_file():
            raise Unreadable("This file is no longer in storage. Upload it again")
        return path

    async def size(self) -> int | None:
        """Return the size of the file in bytes without reading it, if the server tells."""
        if path := self._local_path():
            size = path.stat().st_size
        elif self._place:
            with _storage_errors():
                size = (await obstore.head_async(self._place.store, self._key))["size"]
        else:
            async with _client() as client, _get(client, self._uri) as found:
                length = found.headers.get("content-length")
                size = int(length) if length else None
        if size == 0:
            raise Unreadable("This file is empty")
        return size

    async def on_disk(self, folder: Path) -> Path:
        """Return a path of the file, after copying it into the folder if it is elsewhere."""
        if path := self._local_path():
            return path
        name = PurePosixPath(urlsplit(self._uri).path or self._key)
        path = folder / f"original{''.join(name.suffixes[-2:])[-20:]}"
        if self._place:
            with _storage_errors():
                found = await obstore.get_async(self._place.store, self._key)
                await _write(found.stream(min_chunk_size=_CHUNK), path)
        else:
            async with _client() as client, _get(client, self._uri) as found:
                await _write(found.aiter_bytes(_CHUNK), path)
        return path

    @contextlib.asynccontextmanager
    async def address(self) -> AsyncIterator[str]:
        """Provide an address from which ffmpeg reads only the parts of the file it needs."""
        if path := self._local_path():
            yield f"file:{path}"
        elif self._place:
            async with _relay(partial(_from_bucket, self._place.store, self._key)) as link:
                yield link
        else:
            async with _client() as client, _relay(partial(_from_web, client, self._uri)) as link:
                yield link


@contextlib.asynccontextmanager
async def temporary_folder(prefix: str) -> AsyncIterator[Path]:
    """Provide an empty folder, which is removed afterwards.

    Threads make and remove it. A busy disk takes milliseconds for that, which every request would
    wait for while many files are processed.
    """
    folder = await asyncio.to_thread(
        partial(tempfile.TemporaryDirectory, prefix=prefix, ignore_cleanup_errors=True)
    )
    try:
        yield Path(folder.name)
    finally:
        await asyncio.to_thread(folder.cleanup)


async def _write(chunks: AsyncIterator[Any], path: Path) -> None:
    most = int(cfg_get("server", "max_upload_mb"))
    total = 0
    with path.open("wb") as file:
        async for chunk in chunks:
            total += len(chunk)
            if total > most * 1024 * 1024:
                raise Unreadable(
                    f"This file is larger than {most:,} MB, the most the server opens. "
                    "Whoever runs it can raise that with OA_MAX_UPLOAD_MB"
                )
            await asyncio.to_thread(file.write, chunk)
