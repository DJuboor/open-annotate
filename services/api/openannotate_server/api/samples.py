"""Example projects to try OpenAnnotate with."""

import asyncio
import tempfile
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, Response
from pydantic import Field
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import samples
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.auth import Me_
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.items import Look, preview_of
from openannotate_server.labels import Modality
from openannotate_server.media import picture_of
from openannotate_server.media.files import Unreadable
from openannotate_server.models import Organization
from openannotate_server.queue import enqueue
from openannotate_server.schemas import In, JobOut, Out

router = APIRouter(tags=["samples"])
Db = Annotated[AsyncSession, Depends(get_db)]
_COVERS = 5
# The thumbnails made so far, at most _COVERS for each example.
_pictures: dict[tuple[str, str], bytes] = {}


class SampleOut(Out):
    """An example project that comes with OpenAnnotate."""

    id: str
    name: str
    summary: str
    modality: Modality
    item_count: int
    covers: list[Look] = Field(description="What its first items look like, at most five")


class SamplesIn(In):
    """Which examples to add."""

    sample_ids: list[str] = Field(min_length=1, max_length=100)


@router.get("/samples")
async def list_samples(caller: Me_) -> list[SampleOut]:
    """List the example projects that can be added."""
    found = []
    for sample_id in samples.IDS:
        chosen = await asyncio.to_thread(samples.sample, sample_id)
        found.append(
            SampleOut(
                id=sample_id,
                name=chosen.name,
                summary=chosen.summary,
                modality=chosen.modality,
                item_count=len(chosen.items),
                covers=[
                    Look(
                        modality=chosen.modality,
                        thumb_url=item.file and f"/api/v1/samples/{sample_id}/pictures/{item.file}",
                        preview=preview_of(item.content),
                    )
                    for item in chosen.items[:_COVERS]
                ],
            )
        )
    return found


@router.get("/samples/{sample_id}/pictures/{name}", response_class=Response)
async def get_sample_picture(sample_id: str, name: str, caller: Me_) -> Response:
    """Return the thumbnail of one of the first files of an example project."""
    key = (sample_id, name)
    if key not in _pictures:
        known = sample_id in samples.IDS
        chosen = await asyncio.to_thread(samples.sample, sample_id) if known else None
        if chosen is None or name not in {i.file for i in chosen.items[:_COVERS]}:
            raise Problem(404, "not_found", "This example project has no such picture")
        file = await asyncio.to_thread(samples.file_of, sample_id, name)
        with tempfile.TemporaryDirectory(prefix="oa-sample-") as folder:
            if isinstance(file, bytes):
                path = Path(folder) / name
                path.write_bytes(file)
            else:
                path = file
            try:
                _pictures[key] = await picture_of(path, chosen.modality)
            except Unreadable as exc:  # a video or a recording, without ffmpeg
                raise Problem(404, "not_found", str(exc)) from exc
    headers = {"Cache-Control": "private, max-age=86400"}
    is_drawn = _pictures[key].startswith(b"<svg")  # the waveform of a recording
    media_type = "image/svg+xml" if is_drawn else "image/webp"
    return Response(_pictures[key], media_type=media_type, headers=headers)


@router.post("/orgs/{org_id}/samples", status_code=202)
async def add_samples(
    body: SamplesIn,
    grant: Annotated[Grant[Organization], allow(Organization, P.PROJECT_CREATE)],
    db: Db,
) -> JobOut:
    """Add example projects. The result of the job has their ids: {"projects": {"street": id}}.

    A sample the organization already has is not added again, unless its project was deleted.
    """
    known = samples.IDS
    if unknown := [i for i in body.sample_ids if i not in known]:
        raise Problem(422, "no_such_sample", f"There is no sample “{unknown[0]}”")
    payload = {"sample_ids": list(dict.fromkeys(body.sample_ids))}
    job = enqueue(db, samples.ADD, payload, org_id=grant.org_id, created_by=grant.user.id)
    await db.commit()
    return JobOut.model_validate(job)
