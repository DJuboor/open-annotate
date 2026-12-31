"""Connections to buckets the organization owns. Items are read in place, never copied."""

import json
import re
import uuid
from datetime import datetime
from typing import Annotated, Literal, Self

import httpx
from fastapi import APIRouter, Depends, Query
from pydantic import Field, HttpUrl, field_validator, model_validator
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import buckets, room
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.auth import Name
from openannotate_server.buckets import Listing, StorageCheck
from openannotate_server.config import cfg_get
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.models import (
    Dataset,
    Organization,
    Project,
    ProjectMember,
    StorageConnection,
    TrainedModel,
)
from openannotate_server.net import check_url
from openannotate_server.reports import latest
from openannotate_server.schemas import In, Out
from openannotate_server.security import encrypt

router = APIRouter(tags=["storage"])
Db = Annotated[AsyncSession, Depends(get_db)]


class S3Credentials(In):
    """An access key for S3 or a compatible store such as MinIO, R2 or Ceph."""

    access_key_id: str = Field(min_length=1)
    secret_access_key: str = Field(min_length=1)


class GcsCredentials(In):
    """A Google Cloud service account key, as the JSON text of the key file."""

    service_account_key: str

    @field_validator("service_account_key")
    @classmethod
    def _is_a_key(cls, value: str) -> str:
        """Keep only what identifies the account: the file can also redirect requests."""
        try:
            key = json.loads(value)
            wanted = ("type", "private_key", "private_key_id", "client_email")
            kept = {name: key[name] for name in wanted}
        except (ValueError, KeyError, TypeError) as exc:
            raise ValueError("paste the whole JSON file of a service account key") from exc
        if kept["type"] != "service_account" or not all(isinstance(v, str) for v in kept.values()):
            raise ValueError("this is not the key of a service account")
        return json.dumps(kept)


class AzureCredentials(In):
    """An Azure storage account with its key or a SAS token."""

    # The name becomes part of the address, so it must not be able to change it.
    account_name: str = Field(pattern=r"^[a-z0-9]{3,24}$")
    account_key: str | None = None
    sas_token: str | None = Field(None, description="Files are then streamed through the app")

    @model_validator(mode="after")
    def _one_secret(self) -> Self:
        if bool(self.account_key) == bool(self.sas_token):
            raise ValueError("give either account_key or sas_token")
        if self.sas_token:
            self.sas_token = self.sas_token.removeprefix("?")
        return self


class StorageIn(In):
    """A bucket to connect.

    Without credentials the server's own cloud identity is used, which the person who runs the
    installation has to allow, because every organization on it would share that identity.
    """

    name: Name
    provider: Literal["s3", "gcs", "azure"]
    bucket: str = Field(min_length=1, max_length=255)
    prefix: str = Field("", description="Only files under this path can be read")
    region: str | None = Field(None, pattern=r"^[\w-]{1,64}$")
    endpoint_url: HttpUrl | None = Field(
        None, description="For S3-compatible stores, and for Azure accounts at another address"
    )
    proxy: bool = Field(False, description="Stream files through the app; no CORS setup needed")
    credentials: S3Credentials | GcsCredentials | AzureCredentials | None = Field(
        None, description="Write-only; omit in an update to keep the current ones"
    )

    @field_validator("bucket")
    @classmethod
    def _is_a_name(cls, bucket: str) -> str:
        if not re.fullmatch(r"\$?[A-Za-z0-9][\w.-]*", bucket):
            raise ValueError("enter only the name, such as my-bucket, without s3:// or a path")
        return bucket

    @field_validator("prefix")
    @classmethod
    def _is_a_folder(cls, prefix: str) -> str:
        """End with a slash, so that data does not open data-of-somebody-else."""
        parts = [part for part in prefix.split("/") if part]
        if ".." in parts or "." in parts:
            raise ValueError("must be a folder of the bucket")
        return "".join(f"{part}/" for part in parts)

    @model_validator(mode="after")
    def _fits_the_provider(self) -> Self:
        kinds = {"s3": S3Credentials, "gcs": GcsCredentials, "azure": AzureCredentials}
        if self.credentials and not isinstance(self.credentials, kinds[self.provider]):
            raise ValueError(f"these are not credentials for {self.provider}")
        if self.provider == "gcs" and self.endpoint_url:
            raise ValueError("Google Cloud Storage has no other endpoints. Leave it empty")
        return self


class StorageOut(Out):
    """A connected bucket."""

    id: uuid.UUID
    name: str
    provider: str
    bucket: str
    prefix: str
    region: str | None
    endpoint_url: str | None
    proxy: bool
    has_credentials: bool
    dataset_count: int
    created_at: datetime
    checked_at: datetime | None = Field(description="When it was last tried; null until then")
    problem: str | None = Field(description="What was wrong then, or null when it worked")


class RoomPart(Out):
    """Files that are deleted in one place."""

    kind: Literal["dataset", "exports", "uploads", "other", "models", "database"] = Field(
        description="other: what is deleted soon, pictures in instructions, and what belongs to "
        "projects that the caller cannot open"
    )
    id: uuid.UUID | None = Field(None, description="Of the dataset, or of the project")
    name: str | None = None
    bytes: int
    files: int


class RoomTaken(Out):
    """What takes room in the storage of this installation, the biggest first."""

    parts: list[RoomPart] = Field(description="The biggest 200. Files in connected buckets are not")
    bytes: int = Field(description="All files of this organization")
    free: int | None = Field(description="Left on the disk, when files are in the data folder")
    total: int | None = Field(description="Size of that disk")
    trained_models: int = Field(
        description="Models that were trained here. Their files are on the model server"
    )
    computed_at: datetime | None = Field(description="null until it was added up once")
    refreshing: bool
    refresh_error: str | None


class BrowserCheckIn(In):
    """What a browser found when it loaded the sample of a check."""

    loads: bool


def _shown(connection: StorageConnection, dataset_count: int) -> StorageOut:
    return StorageOut(
        id=connection.id,
        name=connection.name,
        provider=connection.provider,
        bucket=connection.bucket,
        prefix=connection.prefix,
        region=connection.region,
        endpoint_url=connection.endpoint_url,
        proxy=connection.proxy,
        has_credentials=connection.credentials is not None,
        dataset_count=dataset_count,
        created_at=connection.created_at,
        checked_at=connection.checked_at,
        problem=connection.problem,
    )


def _address(body: StorageIn) -> str | None:
    return str(body.endpoint_url).rstrip("/") if body.endpoint_url else None


def _apply(connection: StorageConnection, body: StorageIn) -> None:
    connection.name = body.name
    connection.provider = body.provider
    connection.bucket = body.bucket
    connection.prefix = body.prefix
    connection.region = body.region
    connection.endpoint_url = _address(body)
    connection.proxy = body.proxy
    connection.checked_at = connection.problem = None
    if body.credentials:
        connection.credentials = encrypt(body.credentials.model_dump_json(exclude_none=True))


async def _check_endpoint(body: StorageIn) -> None:
    """Refuse an address that does not exist or must not be reached."""
    if body.endpoint_url:
        try:
            await check_url(str(body.endpoint_url))
        except httpx.ConnectError as exc:
            raise Problem(422, "bad_endpoint", f"endpoint_url: {exc}") from exc


async def _check_identity(body: StorageIn, *, has_credentials: bool) -> None:
    """Refuse an address that must not be reached, and the use of this server's own identity."""
    await _check_endpoint(body)
    if has_credentials:
        return
    if not cfg_get("storage", "ambient_credentials"):
        raise Problem(
            422,
            "credentials_needed",
            "Enter credentials for this bucket. Using the server's own cloud identity instead is "
            "turned off; whoever runs this installation can allow it with OA_AMBIENT_CREDENTIALS",
        )
    if body.endpoint_url:
        message = "Enter credentials: the server's own identity is not sent to other addresses"
        raise Problem(422, "credentials_needed", message)


async def _dataset_count(db: AsyncSession, connection: StorageConnection) -> int:
    used = select(func.count(Dataset.id)).where(
        Dataset.connection_id == connection.id, Dataset.deleted_at.is_(None)
    )
    return await db.scalar(used) or 0


async def _check_items_stay_readable(
    db: AsyncSession, connection: StorageConnection, body: StorageIn
) -> None:
    """Refuse another bucket, or a narrower prefix, while datasets have items there."""
    same_bucket = (body.provider, body.bucket) == (connection.provider, connection.bucket)
    if same_bucket and connection.prefix.startswith(body.prefix):
        return
    name = await db.scalar(
        select(Dataset.name)
        .where(Dataset.connection_id == connection.id, Dataset.item_count > 0)
        .limit(1)
    )
    if name:
        raise Problem(
            409,
            "storage_in_use",
            f"The items of {name!r} are read from {connection.bucket}/{connection.prefix}. "
            "Add another connection instead",
        )


@router.get("/orgs/{org_id}/storage")
async def list_storage(
    grant: Annotated[Grant[Organization], allow(Organization, P.DATA_READ)], db: Db
) -> list[StorageOut]:
    """List connected buckets."""
    rows = await db.execute(
        select(StorageConnection, func.count(Dataset.id))
        .outerjoin(
            Dataset,
            (Dataset.connection_id == StorageConnection.id) & Dataset.deleted_at.is_(None),
        )
        .where(StorageConnection.org_id == grant.org_id)
        .group_by(StorageConnection.id)
        .order_by(func.lower(StorageConnection.name), StorageConnection.id)
    )
    return [_shown(connection, count) for connection, count in rows]


@router.get("/orgs/{org_id}/storage/room")
async def get_room(
    grant: Annotated[Grant[Organization], allow(Organization, P.INTEGRATIONS_MANAGE)], db: Db
) -> RoomTaken:
    """Return what takes room, and where each part can be deleted. A job adds it up."""
    report = await latest(db, room.KIND, org_id=grant.org_id)
    found = report.result or {"parts": []}
    datasets = select(Dataset.id, Dataset.name).where(
        Dataset.org_id == grant.org_id, Dataset.deleted_at.is_(None)
    )
    projects = select(Project.id, Project.name).where(
        Project.org_id == grant.org_id, Project.deleted_at.is_(None)
    )
    if not grant.can(P.PROJECTS_ALL):
        projects = projects.join(ProjectMember, ProjectMember.project_id == Project.id).where(
            ProjectMember.user_id == grant.user.id
        )
    names = {
        "files": {str(i): name for i, name in await db.execute(datasets)}
        if grant.can(P.DATA_READ)
        else {},
        "exports": {str(i): name for i, name in await db.execute(projects)},
    }
    parts, other = [], RoomPart(kind="other", bytes=0, files=0)
    for part in found["parts"]:
        owner, size, files = part["owner"], part["bytes"], part["files"]
        if owner == "uploads":
            parts.append(RoomPart(kind="uploads", bytes=size, files=files))
        elif name := names[part["part"]].get(owner):
            kind = "dataset" if part["part"] == "files" else "exports"
            parts.append(RoomPart(kind=kind, id=owner, name=name, bytes=size, files=files))
        else:
            other.bytes += size
            other.files += files
    if other.files:
        parts.append(other)
    ours = sum(part.bytes for part in parts)
    if models := found.get("models"):
        parts.append(RoomPart(kind="models", **models))
    if database := found.get("database"):
        parts.append(RoomPart(kind="database", bytes=database, files=0))
    trained = (
        select(func.count(TrainedModel.id))
        .join(Project, Project.id == TrainedModel.project_id)
        .where(Project.org_id == grant.org_id, TrainedModel.connection_id.is_not(None))
    )
    return RoomTaken(
        parts=sorted((p for p in parts if p.bytes), key=lambda p: -p.bytes)[:200],
        bytes=ours,
        free=found.get("free"),
        total=found.get("total"),
        trained_models=await db.scalar(trained) or 0,
        computed_at=report.computed_at,
        refreshing=report.refreshing,
        refresh_error=report.error,
    )


@router.post("/orgs/{org_id}/storage", status_code=201)
async def create_storage(
    body: StorageIn,
    grant: Annotated[Grant[Organization], allow(Organization, P.INTEGRATIONS_MANAGE)],
    db: Db,
) -> StorageOut:
    """Connect a bucket."""
    await _check_identity(body, has_credentials=body.credentials is not None)
    connection = StorageConnection(org_id=grant.org_id)
    _apply(connection, body)
    db.add(connection)
    await db.flush()
    record(
        db,
        grant.org_id,
        grant.caller,
        "storage.created",
        connection,
        name=connection.name,
        provider=connection.provider,
        bucket=connection.bucket,
    )
    await db.commit()
    return _shown(connection, 0)


@router.post("/orgs/{org_id}/storage/place", status_code=204)
async def check_place(
    body: StorageIn,
    grant: Annotated[Grant[Organization], allow(Organization, P.INTEGRATIONS_MANAGE)],
) -> None:
    """Check where a bucket is said to be, before anybody makes credentials for it.

    Nothing is stored, and the bucket itself is not asked, because that takes the credentials.
    """
    await _check_endpoint(body)


@router.put("/storage/{storage_connection_id}")
async def update_storage(
    body: StorageIn,
    grant: Annotated[Grant[StorageConnection], allow(StorageConnection, P.INTEGRATIONS_MANAGE)],
    db: Db,
) -> StorageOut:
    """Change a connection."""
    connection = grant.row
    kept = connection.credentials is not None and body.credentials is None
    await _check_identity(body, has_credentials=kept or body.credentials is not None)
    if kept and (body.provider, _address(body)) != (connection.provider, connection.endpoint_url):
        raise Problem(
            422,
            "credentials_needed",
            "Enter the credentials again: they would be sent to another address than before",
        )
    await _check_items_stay_readable(db, connection, body)
    _apply(connection, body)
    record(
        db,
        grant.org_id,
        grant.caller,
        "storage.updated",
        connection,
        name=connection.name,
        new_credentials=body.credentials is not None,
    )
    await db.commit()
    return _shown(connection, await _dataset_count(db, connection))


@router.delete("/storage/{storage_connection_id}", status_code=204)
async def delete_storage(
    grant: Annotated[Grant[StorageConnection], allow(StorageConnection, P.INTEGRATIONS_MANAGE)],
    db: Db,
) -> None:
    """Remove a connection that no dataset uses. The bucket is not touched."""
    connection = grant.row
    names = await db.scalars(
        select(Dataset.name)
        .where(Dataset.connection_id == connection.id, Dataset.deleted_at.is_(None))
        .order_by(Dataset.name)
    )
    if used_by := names.all():
        shown = ", ".join(used_by[:3]) + (f" and {len(used_by) - 3} more" if used_by[3:] else "")
        message = f"This bucket is used by {shown}. Delete or change these datasets first"
        raise Problem(409, "storage_in_use", message)
    record(db, grant.org_id, grant.caller, "storage.deleted", connection, name=connection.name)
    await db.delete(connection)
    await db.commit()


@router.post("/storage/{storage_connection_id}/check")
async def check_storage(
    grant: Annotated[Grant[StorageConnection], allow(StorageConnection, P.INTEGRATIONS_MANAGE)],
    db: Db,
) -> StorageCheck:
    """List and read one file to see whether a connection works. The answer is kept."""
    await db.commit()  # gives the connection back while the store is asked
    found = await buckets.check(grant.row)
    await buckets.remember(db, grant.row, found.error)
    return found


@router.post("/storage/{storage_connection_id}/check/browser", status_code=204)
async def check_storage_in_browser(
    body: BrowserCheckIn,
    grant: Annotated[Grant[StorageConnection], allow(StorageConnection, P.INTEGRATIONS_MANAGE)],
    db: Db,
) -> None:
    """Keep whether a browser could load the sample of the last check. The server cannot tell."""
    await buckets.remember(db, grant.row, None if body.loads else buckets.BROWSERS)


@router.get("/storage/{storage_connection_id}/files")
async def browse_storage(
    grant: Annotated[Grant[StorageConnection], allow(StorageConnection, P.DATA_WRITE)],
    path: Annotated[str, Query(description="Folder below the prefix of the connection")] = "",
) -> Listing:
    """List one folder of a bucket, up to 1,000 entries."""
    return await buckets.browse(grant.row, path)
