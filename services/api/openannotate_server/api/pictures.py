"""Pictures in the instructions of a project: examples of what is right and what is wrong.

The instructions are Markdown, and a picture is written into them as ![What it shows](address).
The address has no host, so it stays true when the installation moves, and everybody who may open
the project sees the picture.
"""

import hashlib
from typing import Annotated

import obstore
from fastapi import APIRouter, Path, Request, Response
from pydantic import Field

from openannotate_server.access import Grant, P, allow
from openannotate_server.errors import Problem
from openannotate_server.media import for_text
from openannotate_server.media.files import Unreadable
from openannotate_server.models import Project
from openannotate_server.schemas import Out
from openannotate_server.storage import own, store_file

router = APIRouter(tags=["projects"])

_MOST_MB = 25


class PictureOut(Out):
    """A picture that is kept for the instructions."""

    url: str = Field(description="Its address on this server, to write as ![What it shows](url)")


def _key(project: Project, name: str) -> str:
    # Whatever lies in the folder of a project goes when the project is deleted, see purge.
    return f"{project.org_id}/{project.id}/pictures/{name}"


@router.post(
    "/projects/{project_id}/pictures",
    status_code=201,
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {"image/*": {"schema": {"type": "string", "format": "binary"}}},
        }
    },
)
async def add_picture(
    request: Request, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)]
) -> PictureOut:
    """Keep a picture for the instructions. The body is the file itself, of at most 25 MB."""
    data = bytearray()
    async for chunk in request.stream():
        data += chunk
        if len(data) > _MOST_MB * 1024 * 1024:
            raise Problem(413, "too_large", f"Pictures may have at most {_MOST_MB} MB")
    try:
        picture = await for_text(bytes(data))
    except Unreadable as exc:
        raise Problem(422, "bad_file", str(exc)) from exc
    return PictureOut(url=await keep(grant.row, picture))


async def keep(project: Project, picture: bytes) -> str:
    """Store a picture that is ready to be shown, and return its address."""
    # The same picture twice is one file, and an address never shows anything else later.
    name = f"{hashlib.sha256(picture).hexdigest()[:16]}.webp"
    await store_file(_key(project, name), picture, "image/webp")
    return f"/api/v1/projects/{project.id}/pictures/{name}"


@router.get(
    "/projects/{project_id}/pictures/{name}",
    response_class=Response,
    responses={200: {"content": {"image/webp": {}}}},
)
async def get_picture(
    name: Annotated[str, Path(pattern=r"^[0-9a-f]{16}\.webp$")],
    grant: Annotated[Grant[Project], allow(Project, P.MEMBER)],
) -> Response:
    """Return a picture of the instructions."""
    try:
        found = await obstore.get_async(own().store, _key(grant.row, name))
        picture = bytes(await found.bytes_async())
    except FileNotFoundError as exc:
        raise Problem(404, "not_found", "This picture no longer exists") from exc
    headers = {
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
    }
    return Response(picture, media_type="image/webp", headers=headers)
