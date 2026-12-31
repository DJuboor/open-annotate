"""Streams files that browsers cannot fetch from the bucket themselves.

These routes take no session: the signature in the link is the permission. See storage.link.
"""

import uuid
from collections.abc import AsyncIterator
from typing import Annotated

import obstore
from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.config import cfg_get
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.items import media_type_of
from openannotate_server.models import StorageConnection
from openannotate_server.storage import (
    OWN,
    Place,
    connected,
    link_is_valid,
    own,
    requested_range,
    writing,
)

router = APIRouter(tags=["files"])

_CHUNK = 1024 * 1024
# Uploaded files are untrusted: opened as a page, they must not run scripts on this origin.
_HEADERS = {
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=3600",
    "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    "X-Content-Type-Options": "nosniff",
}


def _check(method: str, place_id: str, key: str, e: int, s: str) -> None:
    if not link_is_valid(method, place_id, key, e, s):
        raise Problem(403, "link_expired", "This link has expired. Reload the page")


async def _place(db: AsyncSession, place_id: str) -> Place:
    if place_id == OWN:
        return own()
    connection = await db.get(StorageConnection, uuid.UUID(place_id))
    if connection is None:
        raise Problem(404, "not_found", "The storage connection of this file was removed")
    try:
        return connected(connection)
    except LookupError as exc:
        raise Problem(409, "credentials_needed", str(exc)) from exc


@router.get("/files/{place_id}/{key:path}", include_in_schema=False)
async def read_file(
    place_id: str,
    key: str,
    e: int,
    s: str,
    request: Request,
    db: Annotated[AsyncSession, Depends(get_db)],
) -> Response:
    """Stream a file, or the part of it that a media player asks for."""
    _check("GET", place_id, key, e, s)
    place = await _place(db, place_id)
    await db.close()  # a slow download must not hold a database connection
    try:
        meta = await obstore.head_async(place.store, key)
    except FileNotFoundError as exc:
        raise Problem(404, "not_found", "This file no longer exists in storage") from exc
    size = meta["size"]
    etag = f'"{(meta["e_tag"] or "").strip(chr(34))}"'
    headers = _HEADERS | {"ETag": etag}
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    try:
        part = requested_range(request.headers.get("range"), size)
    except ValueError as exc:
        outside = {"Content-Range": f"bytes */{size}"}
        raise Problem(416, "bad_range", str(exc), headers=outside) from exc
    start, end = part or (0, size)
    if part:
        headers["Content-Range"] = f"bytes {start}-{end - 1}/{size}"
    headers["Content-Length"] = str(end - start)
    media_type = media_type_of(key) or "application/octet-stream"
    if size == 0:
        return Response(b"", media_type=media_type, headers=headers)
    found = await obstore.get_async(place.store, key, options={"range": (start, end)})

    async def body() -> AsyncIterator[bytes]:
        async for chunk in found.stream(min_chunk_size=_CHUNK):
            yield bytes(chunk)

    return StreamingResponse(body(), 206 if part else 200, headers, media_type)


@router.put("/files/{place_id}/{key:path}", status_code=204, include_in_schema=False)
async def write_file(place_id: str, key: str, e: int, s: str, request: Request) -> None:
    """Store an upload."""
    _check("PUT", place_id, key, e, s)
    if place_id != OWN:
        raise Problem(403, "forbidden", "Uploads go to this installation's own storage")
    most = int(cfg_get("server", "max_upload_mb")) * 1024 * 1024

    async def body() -> AsyncIterator[bytes]:
        total = 0
        async for chunk in request.stream():
            total += len(chunk)
            if total > most:
                raise Problem(413, "too_large", f"Files may be at most {most // 1024**2:,} MB")
            yield chunk

    await obstore.put_async(own().store, key, body(), **writing())
