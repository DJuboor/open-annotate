"""Moving in from other tools, and bringing the setup of a Label Studio project along."""

from typing import Annotated

from fastapi import APIRouter, Depends
from pydantic import Field
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.access import Grant, P, allow
from openannotate_server.answers import say_who
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.formats.label_studio_config import schema_from_config
from openannotate_server.label_imports import need_uploads
from openannotate_server.labels import LabelSchema, Modality
from openannotate_server.models import Organization
from openannotate_server.moving import MOVE, MoveIn, MoveInPreview, MoveInTry, preview
from openannotate_server.queue import enqueue
from openannotate_server.schemas import In, JobOut, Out

router = APIRouter(tags=["label schemas"])


class LabelStudioConfig(In):
    """The labeling configuration of a project: Settings, Labeling Interface, Code."""

    config: str = Field(min_length=1, max_length=1_000_000, description="XML that starts with View")


class ConvertedSchema(Out):
    """The label schema for a configuration. Nothing is saved: create a label schema with it."""

    label_schema: LabelSchema
    modality: Modality | None = Field(description="What the configuration labels")
    notes: list[str] = Field(description="What changed or has to be added by hand")


@router.post("/orgs/{org_id}/label-studio-config")
async def convert_label_studio_config(
    body: LabelStudioConfig,
    grant: Annotated[Grant[Organization], allow(Organization, P.ONTOLOGY_WRITE)],
) -> ConvertedSchema:
    """Turn a Label Studio configuration into a label schema to look at and save."""
    try:
        found = schema_from_config(body.config)
    except ValueError as exc:
        raise Problem(422, "invalid_config", f"Cannot read this configuration: {exc}") from exc
    return ConvertedSchema.model_validate(found)


Db = Annotated[AsyncSession, Depends(get_db)]
Creator = Annotated[Grant[Organization], allow(Organization, P.PROJECT_CREATE)]


def _may_move_in(grant: Grant[Organization]) -> None:
    for needed in (P.DATA_WRITE, P.ONTOLOGY_WRITE):
        if not grant.can(needed):
            raise Problem(
                403,
                "forbidden",
                f"Moving in makes a dataset and a label schema. It needs the {needed} permission",
            )


@router.post("/orgs/{org_id}/move-in/preview", tags=["projects"])
async def preview_move_in(body: MoveInTry, grant: Creator, db: Db) -> MoveInPreview:
    """Read an export of another tool and say what project it makes. Nothing is saved.

    Label Studio, Argilla, doccano, Prodigy, CVAT, COCO, YOLO, Pascal VOC and more. Put the setup
    of the tool into the same archive: the labeling configuration of Label Studio, or the settings
    that Argilla writes. Without it, the labels say what the label schema has to hold.
    """
    _may_move_in(grant)
    return await preview(db, grant.org_id, body)


@router.post("/orgs/{org_id}/move-in", status_code=202, tags=["projects"])
async def move_in(body: MoveIn, grant: Creator, db: Db) -> JobOut:
    """Make a dataset, a label schema and a project of an export of another tool.

    The result of the job has project_id, dataset_id, the numbers of items, finished, suggested
    and labels, and problems: what was left out and why.
    """
    _may_move_in(grant)
    await need_uploads(grant.org_id, [body.uri, *body.media_uris])
    await say_who(db, grant.org_id, body.people)
    job = enqueue(
        db,
        MOVE,
        {"move_in": body.model_dump(mode="json")},
        org_id=grant.org_id,
        created_by=grant.user.id,
    )
    await db.commit()
    return JobOut.model_validate(job)
