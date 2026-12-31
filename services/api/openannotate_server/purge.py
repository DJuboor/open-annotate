"""Deleting what holds many rows: datasets, projects and organizations.

The row is marked deleted in the request, so it disappears at once. A job then removes what is
in it, a few thousand rows at a time, so nobody else waits for a long transaction.
"""

import uuid
from datetime import UTC, datetime

import obstore
from sqlalchemy import delete, exists, func, select

from openannotate_server.auth import Caller
from openannotate_server.db import AsyncSession, session
from openannotate_server.events import record
from openannotate_server.models import (
    ApiKey,
    Dataset,
    Export,
    Item,
    Ontology,
    OntologyVersion,
    Organization,
    Project,
    Task,
    User,
)
from openannotate_server.queue import Running, enqueue, handler
from openannotate_server.storage import delete_files, own

_CHUNK = 2000
_KINDS: dict[str, type[Dataset | Project | Organization]] = {
    "dataset": Dataset,
    "project": Project,
    "organization": Organization,
}


def remove(
    db: AsyncSession,
    row: Dataset | Project | Organization,
    caller: Caller,
    schema: Ontology | None = None,
) -> None:
    """Mark a row deleted and have everything in it removed. The caller commits.

    Args:
        db: The session.
        row: What is deleted.
        caller: Who deletes it.
        schema: A label schema that goes with a project, as soon as nothing refers to it.
    """
    row.deleted_at = datetime.now(UTC)
    org_id = row.id if isinstance(row, Organization) else row.org_id
    kind = next(k for k, model in _KINDS.items() if isinstance(row, model))
    record(db, org_id, caller, f"{kind}.deleted", row, name=row.name)
    # The job belongs to nobody, because its own row must outlive the organization.
    payload = {"kind": kind, "id": str(row.id), "org_id": str(org_id)}
    if schema:
        record(db, org_id, caller, "ontology.deleted", schema, name=schema.name)
        payload["ontology_id"] = str(schema.id)
    enqueue(db, "purge", payload)


async def _delete_chunks(job: Running, model: type[Item | Task], owner: object) -> None:
    """Delete the rows of a table that belong to an owner, and what belongs to them."""
    async with session() as db:
        total = await db.scalar(select(func.count()).select_from(model).where(owner)) or 0
    for done in range(0, total + _CHUNK, _CHUNK):
        async with session() as db:
            some = select(model.id).where(owner).limit(_CHUNK)
            result = await db.execute(delete(model).where(model.id.in_(some)))
            await db.commit()
        if result.rowcount == 0:
            break
        await job.progress(done / (total + 1), f"{done:,} of {total:,} removed")


async def _delete_files(prefix: str) -> None:
    async for chunk in obstore.list(own().store, prefix=prefix, chunk_size=1000):
        await obstore.delete_async(own().store, [f["path"] for f in chunk])


@handler("files.delete")
async def delete_files_of_items(job: Running) -> None:
    """Delete files whose items are gone. See items.delete_items."""
    await delete_files(job.payload["keys"])


@handler("purge")
async def purge(job: Running) -> None:
    """Remove everything in a row that was marked deleted, then the row itself."""
    kind, row_id, org_id = job.payload["kind"], uuid.UUID(job.payload["id"]), job.payload["org_id"]
    if kind == "project":
        await _delete_chunks(job, Task, Task.project_id == row_id)
    elif kind == "dataset":
        await _delete_chunks(job, Item, Item.dataset_id == row_id)
    else:
        async with session() as db:
            projects = (await db.scalars(select(Project.id).where(Project.org_id == row_id))).all()
        for project_id in projects:
            await _delete_chunks(job, Task, Task.project_id == project_id)
        await _delete_chunks(job, Item, Item.org_id == row_id)
    # Uploads, thumbnails and exports are kept in folders by owner, see storage.upload_key.
    await _delete_files(f"{org_id}/" if kind == "organization" else f"{org_id}/{row_id}/")
    async with session() as db:
        if kind == "organization":
            keys = select(ApiKey.user_id).where(ApiKey.org_id == row_id)
            await db.execute(delete(User).where(User.is_service, User.id.in_(keys)))
        await db.execute(delete(_KINDS[kind]).where(_KINDS[kind].id == row_id))
        if schema_id := job.payload.get("ontology_id"):
            versions = select(OntologyVersion.id).where(OntologyVersion.ontology_id == schema_id)
            await db.execute(
                delete(Ontology).where(
                    Ontology.id == uuid.UUID(schema_id),
                    ~exists().where(Project.ontology_version_id.in_(versions)),
                    ~exists().where(Export.ontology_version_id.in_(versions)),
                )
            )
        await db.commit()
