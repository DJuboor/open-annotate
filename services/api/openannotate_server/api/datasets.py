"""Datasets and the items in them: adding, finding and organizing data."""

import asyncio
import tempfile
import uuid
from datetime import datetime
from pathlib import Path, PurePosixPath
from typing import Annotated, Any, Literal, Self

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import Base64Bytes, Field, field_validator, model_validator
from sqlalchemy import exists, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import (
    datasets,
    evenly,
    imports,
    items,
    listing,
    patients,
    scans,
    search,
)
from openannotate_server.access import Grant, P, allow
from openannotate_server.alike import DESCRIBED, HEARD, Way
from openannotate_server.api.auth import Name
from openannotate_server.config import cfg_get
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.items import (
    ItemFilter,
    ItemIn,
    ItemOut,
    ItemsAdded,
    Look,
    Scalar,
    Selection,
    ToLabel,
    clean_tags,
    connection_of,
    item_out,
    media_type_of,
    modality_of,
    sounds_of,
    storable,
    view_url,
)
from openannotate_server.label_imports import need_uploads
from openannotate_server.labels import Modality
from openannotate_server.media import sheets
from openannotate_server.models import (
    Dataset,
    Item,
    ItemState,
    Organization,
    Project,
    ProjectMember,
    StorageConnection,
    Task,
    TaskState,
)
from openannotate_server.pages import Page
from openannotate_server.purge import remove
from openannotate_server.queue import enqueue
from openannotate_server.rows import BadFile, FirstRow, RowsAre
from openannotate_server.schemas import In, JobOut, Out
from openannotate_server.series import Series
from openannotate_server.storage import UPLOADS, own, store_file, upload_headers

router = APIRouter(tags=["data"])
Db = Annotated[AsyncSession, Depends(get_db)]
# Up to this size, files that may name a patient never touch the disk before they are cleaned.
_SCANS_IN_MEMORY = 128 * 1024**2


class DatasetIn(In):
    """A new dataset."""

    name: Name
    description: str | None = None
    storage_connection_id: uuid.UUID | None = Field(None, description="Bucket its items live in")
    keep_dates: bool = Field(
        False,
        description="Whether EDF files that are uploaded keep the day on which somebody was "
        "measured. Names, birth dates and hospitals are always taken out",
    )


class DatasetPatch(In):
    """Changes to a dataset. What is left out stays as it is."""

    name: Name | None = None
    description: str | None = None
    storage_connection_id: uuid.UUID | None = None
    keep_dates: bool = False  # of files that are added from now on


class DatasetOut(Out):
    """A dataset."""

    id: uuid.UUID
    name: str
    description: str | None
    storage_connection_id: uuid.UUID | None
    item_count: int
    modalities: dict[Modality, int]
    keep_dates: bool
    covers: list[Look] = Field(description="Up to five pictures, or how as many texts begin")
    created_at: datetime
    updated_at: datetime


class ItemsIn(In):
    """Items to add in one request. For more, send several requests or start an import."""

    items: list[ItemIn] = Field(min_length=1, max_length=1000)


class ItemUse(Out):
    """A project that labels an item."""

    project_id: uuid.UUID
    project_name: str
    task_id: uuid.UUID
    state: TaskState
    is_gold: bool = Field(description="Its answer is known, and people are checked with it")


class ItemDetail(ItemOut):
    """An item with its file and where it is used."""

    uri: str | None
    url: str | None
    content: dict[str, Any] | None
    fps: float | None
    checksum: str | None
    series: Series | None = Field(None, description="The channels and the time of a time series")
    speech: str | None = Field(
        None,
        description="What is said in a recording or a video, as a small model understood it. Of a "
        "long one these are four parts of half a minute",
    )
    uses: list[ItemUse]


class ItemPatch(In):
    """Changes to an item."""

    metadata: dict[str, Any] | None = Field(None, description="Replaces all of the metadata")
    tags: list[str] | None = Field(None, description="Replaces all of the tags")

    @field_validator("tags")
    @classmethod
    def _tags_are_clean(cls, tags: list[str] | None) -> list[str] | None:
        return None if tags is None else clean_tags(tags)

    @field_validator("metadata")
    @classmethod
    def _can_be_stored(cls, metadata: dict[str, Any] | None) -> dict[str, Any] | None:
        return storable(metadata)


class ItemQuery(In):
    """A filter with an order. The default order is newest first.

    after pages through the newest items without missing any while others are added. offset jumps
    to any place in any order. Items that lack the number they are sorted by come last.
    """

    filter: ItemFilter = ItemFilter()
    sort: str | None = Field(
        None,
        description="oldest, name, a signal, or metadata: and a field. All but oldest with - for "
        "descending",
    )
    after: uuid.UUID | None = None
    offset: int = Field(0, ge=0, le=100_000_000)
    limit: int = Field(100, ge=1, le=500)

    @model_validator(mode="after")
    def _one_way_to_page(self) -> Self:
        if self.after and (self.sort or self.offset):
            raise ValueError("after pages through the newest items. Use offset together with sort")
        return self


class ItemsEdit(In):
    """A change to many items at once."""

    items: Selection
    action: Literal["add_tags", "remove_tags", "set_metadata", "delete"]
    tags: list[str] = []
    metadata: dict[str, Any] = Field(
        {}, description="Fields to set. Others stay, and null takes a field away"
    )

    @model_validator(mode="after")
    def _values_fit_the_action(self) -> Self:
        self.tags = clean_tags(self.tags)
        self.metadata = storable(self.metadata)
        if bool(self.tags) != self.action.endswith("_tags"):
            needed = "takes no tags" if self.tags else "needs at least one tag"
            raise ValueError(f"{self.action} {needed}")
        if bool(self.metadata) != (self.action == "set_metadata"):
            needed = "takes no metadata" if self.metadata else "needs at least one field"
            raise ValueError(f"{self.action} {needed}")
        return self


class Affected(Out):
    """How many rows changed."""

    count: int


class ItemsEdited(Affected):
    """How many items were selected. With a job, they change in the background."""

    job: JobOut | None = None
    undo: list[datasets.ItemChange] = Field(
        [], description="Takes the change back. Empty when nothing changed, or when a job does it"
    )


class ItemsRestore(In):
    """A change to each of some items, such as the undo of an edit."""

    items: list[datasets.ItemChange] = Field(max_length=2000)


class ItemsMatching(In):
    """Some items, and the filter that they may match."""

    item_ids: list[uuid.UUID] = Field(max_length=10_000)
    filter: ItemFilter


class SelectionProject(Out):
    """A project that has some of the items."""

    id: uuid.UUID
    name: str
    items: int


class SelectionUsage(Out):
    """What some items are, and what is deleted together with them."""

    items: int
    kinds: dict[Modality, int] = Field(description="Without items that could not be opened")
    tasks: int
    worked_on: int = Field(description="Tasks with submitted labels")
    labels: int = Field(description="Final labels. What else people made is not counted")
    projects: list[SelectionProject] = Field(description="Those that the caller can see")
    tags: list[tuple[str, int]] = Field(description="Their tags, and how many have each")
    looks: list[Look] = Field(description="Up to five pictures, or how as many texts begin")


class SelectionTags(Out):
    """The tags that tell some items apart. Those that all of them have are left out.

    Without any, the folders that the items are in, with a slash at the end as in cat/.
    """

    items: int
    tagged: int = Field(description="Items with at least one of these tags")
    tags: list[tuple[str, int]] = Field(description="With how many items have each, at most 1,000")
    together: list[tuple[str, str]] = Field(description="Pairs of tags that some items have both")


class UploadFile(In):
    """A file about to be uploaded."""

    name: str = Field(min_length=1, max_length=1024)
    size: int = Field(ge=0)
    media_type: str | None = None
    start: Base64Bytes | None = Field(
        None,
        max_length=12_000_000,
        description="Of a table: its first 64 KB, or for Parquet the last ones with the names of "
        "its columns. An Excel file only helps as a whole. It tells measurements over time from "
        "lists of things to label. The first file of a folder answers for the others with the same "
        "ending, and the first of all for folders where none is sent",
    )


class UploadsIn(In):
    """Files about to be uploaded."""

    files: list[UploadFile] = Field(min_length=1, max_length=500)
    only_new: bool = Field(
        False,
        description="Leave out files that are in the dataset already: those whose name is the key "
        "of an item of the same size. An upload that was interrupted goes on this way",
    )


class UploadsCheck(In):
    """Files that somebody would like to upload."""

    files: list[UploadFile] = Field(min_length=1, max_length=5000)


class UploadVerdict(Out):
    """What would happen to a file: add it, replace the item of that name, or leave it out."""

    verdict: Literal["new", "changed", "same", "unsupported", "too_large"]
    modality: Modality | None
    has_time: bool = Field(
        True,
        description="false for measurements without a column that says when they were made. Add "
        "them with the number of samples a second as rate in their metadata",
    )


class UploadTarget(Out):
    """Where to PUT the bytes of a file, and the uri to add it with afterwards."""

    name: str = Field(description="As it was sent, folders included. Use it as the key of the item")
    url: str
    headers: dict[str, str]
    uri: str


class BucketImport(In):
    """Every matching file of the dataset's bucket."""

    source: Literal["bucket"] = "bucket"
    path: str = Field("", description="Folder below the prefix of the connection")
    pattern: str = Field(
        "*",
        description="A file name in any folder, such as *.jpg, or a path, such as day/*/*.jpg."
        " ** stands for any folders",
    )
    limit: int | None = Field(None, ge=1)


class FileImport(In):
    """An uploaded JSONL, CSV, Excel or Parquet file with one item per row, or a ZIP of media files.

    columns says which column holds what, for files that use other names: {"text": "body"}.
    The names on the left are those of rows.FIELDS, and an empty one on the right means that no
    column holds it. A row becomes a chat when it has messages, a prompt or answers to compare,
    else a file when it has an address, else a text. The class of a row becomes a tag, and columns
    that are not recognized become metadata. The columns of a table without names are called
    Column 1, Column 2 and so on.
    """

    source: Literal["file"] = "file"
    uri: str
    format: Literal["auto", "jsonl", "csv", "excel", "parquet", "zip"] = "auto"
    columns: dict[str, str] = {}
    first_row: FirstRow | None = Field(
        None,
        description="Whether the first row of a CSV or Excel file names the columns, or is data"
        " like the others. The rows below it say so when this is omitted",
    )
    rows_are: RowsAre | None = Field(
        None,
        description="Whether each row is an item, or says something about one that is in the"
        " dataset: the column id calls it by its key or file name, the others become its metadata,"
        " and its class a tag. What the rows say decides when this is omitted",
    )
    tags: list[str] = Field([], description="For every item that is made")
    limit: int | None = Field(None, ge=1, description="Episodes to take of a dataset of LeRobot")

    _tags = field_validator("tags")(clean_tags)


class HuggingFaceImport(In):
    """Rows of a public dataset on the Hugging Face Hub.

    One of LeRobot needs its name and nothing else. Every episode becomes an item with the videos of
    its cameras beside it, which stay on the Hub, and limit counts episodes.
    """

    source: Literal["huggingface"] = "huggingface"
    repo: str = Field(pattern=r"^[\w.-]+/[\w.-]+$|^[\w.-]+$")
    config: str = "default"
    split: str = "train"
    columns: dict[str, str] = {}
    limit: int = Field(10_000, ge=1, le=1_000_000)


class LeRobotImport(In):
    """A dataset of LeRobot, in version 2.1 or 3, whose files were uploaded one by one.

    One on the Hub, in a bucket or in a ZIP is recognized by the other sources.
    """

    source: Literal["lerobot"] = "lerobot"
    name: str = Field(min_length=1, max_length=200, description="What its items begin with")
    files: dict[str, str] = Field(
        description='The uri of every upload by its path in the dataset, such as "meta/info.json".'
        " Videos and tables of episodes that are not imported can be missing",
        max_length=200_000,
    )
    limit: int | None = Field(None, ge=1, description="Only the first episodes")


class TraceImport(In):
    """An uploaded file of agent traces, each of which becomes a chat to review."""

    source: Literal["traces"] = "traces"
    uri: str
    format: Literal["auto", "openai", "anthropic", "opentelemetry", "langsmith", "langfuse"] = (
        "auto"
    )


class ScanImport(In):
    """Medical images whose files were sent to /datasets/{id}/scans."""

    source: Literal["scans"] = "scans"
    uris: list[str] = Field(min_length=1, max_length=10_000)
    tags: list[str] = Field([], description="For every item that is made")
    metadata: dict[str, Any] = Field({}, description="For every item that is made")

    _tags = field_validator("tags")(clean_tags)


class ScansReceived(Out):
    """Files of medical images that have arrived, without the patient."""

    uri: str = Field(description="For the import with the source scans")
    files: int
    left_out: dict[str, int] = Field(description="DICOM files without a picture, by their kind")
    skipped: dict[str, int] = Field(description="Other files, by their ending")


ImportIn = Annotated[
    BucketImport | FileImport | HuggingFaceImport | LeRobotImport | TraceImport | ScanImport,
    Field(discriminator="source"),
]


class Facet(Out):
    """A tag or metadata field, with its most common values."""

    field: str
    values: list[tuple[Scalar, int]] = Field(
        description="Empty when nearly every item has another one"
    )


class SignalRange(Out):
    """The spread of a number in a dataset, for sliders and histograms."""

    name: str
    low: float
    high: float
    histogram: list[int]


class Facets(Out):
    """What items can be filtered by. Computed from a sample in very large datasets."""

    tags: list[tuple[str, int]]
    metadata: list[Facet]
    numbers: list[SignalRange] = Field(description="Metadata fields with measured values")
    signals: list[SignalRange]


class SearchIn(In):
    """Search by meaning: a description, or an item to find similar ones to."""

    text: str | None = Field(None, max_length=500)
    item_id: uuid.UUID | None = None
    way: Way | None = Field(
        None,
        description="Compare by what one sees (look), what is written or said (words), who speaks "
        "(voice), what it sounds like (sound) or how curves run (shape). Without it, words look in "
        "all of these where they can, and an item is compared by what says most about it",
    )
    filter: ItemFilter | None = Field(None, description="Look only among these items")
    limit: int = Field(50, ge=1, le=500)

    @model_validator(mode="after")
    def _one_query(self) -> Self:
        if (self.text is None) == (self.item_id is None):
            raise ValueError("give either text or item_id")
        if self.text is not None and self.way not in (None, *DESCRIBED):
            raise ValueError("words can describe what is seen, said or heard: look, words or sound")
        return self


class SearchHit(Out):
    """An item and how close it is, from 0 to 1."""

    item: ItemOut
    way: Way = Field(description="How it was compared")
    score: float = Field(description="Only comparable with others that were compared the same way")


class IndexedWay(Out):
    """How many items can be found in one way."""

    way: Way
    model: str = Field(description="What makes embeddings: a connection or the built-in model")
    indexed: int
    possible: int = Field(description="Items that the model can look at, indexed or not")


class IndexState(Out):
    """Whether a dataset can be searched by meaning. The numbers add up those of all ways."""

    model: str | None = Field(description="What makes embeddings of what says most about the items")
    indexed: int
    possible: int
    ways: list[IndexedWay]


class DuplicateGroup(Out):
    """Items that look the same."""

    exact: bool = Field(description="Copies of one file, rather than images that look alike")
    count: int
    items: list[ItemOut] = Field(description="The one to keep first, at most 100")
    stay: list[uuid.UUID] = Field(
        description="What stays unless you choose: the first one, and those that somebody decided "
        "to keep before another file joined them"
    )


class Duplicates(Out):
    """The largest groups of duplicates, and how many there are in all."""

    groups: list[DuplicateGroup]
    group_count: int
    spare: int = Field(description="Items that could go, which are all but those in stay")


class DuplicatesChoice(In):
    """Which duplicates stay: of each group those in its stay, unless somebody chose others."""

    exact: bool | None = Field(None, description="Only copies, or only look-alikes. null is both")
    keep: list[search.Staying] = Field(
        [], max_length=10_000, description="The groups where somebody chose what stays"
    )
    since: uuid.UUID | None = Field(
        None, description="Only groups with an item that has this id or a later one"
    )


class DuplicatesEdit(DuplicatesChoice):
    """What to do with all duplicates except the ones that stay."""

    action: Literal["add_tags", "delete"]
    tags: list[str] = []

    @model_validator(mode="after")
    def _tags_fit_the_action(self) -> Self:
        self.tags = clean_tags(self.tags)
        if bool(self.tags) == (self.action == "delete"):
            needed = "takes no tags" if self.tags else "needs at least one tag"
            raise ValueError(f"{self.action} {needed}")
        return self


class DuplicatesKeep(In):
    """A group of duplicates of which everything stays."""

    item_ids: list[uuid.UUID] = Field(min_length=2, max_length=10_000)


class DuplicatesKept(Out):
    """A decision about a group, and what takes it back."""

    undo: list[search.KeptWith]


class DuplicatesUnkeep(In):
    """What keeping a group returned."""

    items: list[search.KeptWith] = Field(max_length=10_000)


class DuplicatesCount(Out):
    """How many of the items that came last a dataset had before."""

    processing: int = Field(description="Not read yet. Ask again until there are none")
    copies: int = Field(description="The same file as an earlier item, under any name")
    alike: int | None = Field(
        description="Others that look almost like an earlier one. null when that was not compared, "
        "in datasets of more than 20,000 items"
    )


async def _items_out(db: AsyncSession, ids: list[uuid.UUID]) -> list[ItemOut]:
    """Return items in the order of their ids."""
    found = {i.id: i for i in await db.scalars(select(Item).where(Item.id.in_(ids)))}
    sounds = await sounds_of(db, found.values())
    return [await item_out(found[i], sounds.get(i)) for i in ids if i in found]


# What S3 and Azure accept in one request, in megabytes.
_MOST_IN_ONE_PUT = 5000


async def _shown(db: AsyncSession, *rows: Dataset) -> list[DatasetOut]:
    ids = [row.id for row in rows]
    covers = await datasets.covers(db, ids)
    return [
        DatasetOut(
            id=row.id,
            name=row.name,
            description=row.description,
            storage_connection_id=row.connection_id,
            item_count=row.item_count,
            modalities=row.modalities,
            keep_dates=row.keep_dates,
            covers=covers[row.id],
            created_at=row.created_at,
            updated_at=row.updated_at,
        )
        for row in rows
    ]


async def _check_connection(
    db: AsyncSession, org_id: uuid.UUID, connection_id: uuid.UUID | None
) -> None:
    """Refuse a storage connection that this organization does not have."""
    if connection_id is None:
        return
    connection = await db.get(StorageConnection, connection_id)
    if connection is None or connection.org_id != org_id:
        raise Problem(422, "no_such_storage", "This storage connection does not exist")


async def _change_connection(
    db: AsyncSession, dataset: Dataset, connection_id: uuid.UUID | None
) -> None:
    """Refuse to swap the bucket under items. One can be added to a dataset that has none."""
    await _check_connection(db, dataset.org_id, connection_id)
    if dataset.connection_id in (None, connection_id):
        return
    if await db.scalar(select(exists().where(Item.dataset_id == dataset.id))):
        raise Problem(
            409,
            "dataset_has_items",
            "The items of this dataset are read from its current bucket. "
            "Create another dataset for the new bucket",
        )


async def _detail(db: AsyncSession, grant: Grant[Item]) -> ItemDetail:
    """Return an item with its link, and the projects with it that the caller can open."""
    item = grant.row
    dataset = await db.get_one(Dataset, item.dataset_id)
    if dataset.deleted_at:
        raise Problem(404, "not_found", "Item not found")
    connection = await connection_of(db, dataset)
    try:
        url = await view_url(item, connection)
    except LookupError:  # the bucket of this item is not connected any more
        url = None
    uses = (
        select(
            Task.project_id,
            Project.name.label("project_name"),
            Task.id,
            Task.state,
            Task.gold.is_not(None).label("is_gold"),
        )
        .join(Project, Project.id == Task.project_id)
        .where(Task.item_id == item.id, Project.deleted_at.is_(None))
        .order_by(Task.id)
    )
    if not grant.can(P.PROJECTS_ALL):
        member = exists().where(
            ProjectMember.project_id == Project.id, ProjectMember.user_id == grant.user.id
        )
        uses = uses.where(member)
    speech = select(Item.file_text).where(Item.id == item.id, Item.modality.in_(HEARD))
    return ItemDetail(
        **(await item_out(item)).model_dump(exclude={"speech"}),
        speech=await db.scalar(speech) or None,
        uri=item.uri,
        url=url,
        content=item.content,
        fps=item.fps,
        checksum=item.checksum,
        series=await db.scalar(select(Item.series).where(Item.id == item.id)),
        uses=[
            ItemUse(
                project_id=use.project_id,
                project_name=use.project_name,
                task_id=use.id,
                state=use.state,
                is_gold=use.is_gold,
            )
            for use in await db.execute(uses)
        ],
    )


@router.get("/orgs/{org_id}/datasets")
async def list_datasets(
    grant: Annotated[Grant[Organization], allow(Organization, P.DATA_READ)], db: Db
) -> list[DatasetOut]:
    """List the datasets of an organization."""
    rows = await db.scalars(
        select(Dataset)
        .where(Dataset.org_id == grant.org_id, Dataset.deleted_at.is_(None))
        .order_by(func.lower(Dataset.name), Dataset.id)
    )
    return await _shown(db, *rows)


@router.post("/orgs/{org_id}/datasets", status_code=201)
async def create_dataset(
    body: DatasetIn,
    grant: Annotated[Grant[Organization], allow(Organization, P.DATA_WRITE)],
    db: Db,
) -> DatasetOut:
    """Create a dataset."""
    await _check_connection(db, grant.org_id, body.storage_connection_id)
    dataset = Dataset(
        org_id=grant.org_id,
        name=body.name,
        description=body.description,
        connection_id=body.storage_connection_id,
        keep_dates=body.keep_dates,
        created_by=grant.user.id,
    )
    db.add(dataset)
    await db.flush()
    record(db, grant.org_id, grant.caller, "dataset.created", dataset, name=dataset.name)
    await db.commit()
    return (await _shown(db, dataset))[0]


@router.get("/datasets/{dataset_id}")
async def get_dataset(
    grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)], db: Db
) -> DatasetOut:
    """Return a dataset."""
    return (await _shown(db, grant.row))[0]


@router.patch("/datasets/{dataset_id}")
async def update_dataset(
    body: DatasetPatch, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_WRITE)], db: Db
) -> DatasetOut:
    """Change a dataset."""
    dataset = grant.row
    changes = body.model_dump(exclude_unset=True)
    if changes.get("name", "") is None:
        raise Problem(422, "invalid", "name: a dataset needs a name")
    if "storage_connection_id" in changes:
        connection_id = changes.pop("storage_connection_id")
        await _change_connection(db, dataset, connection_id)
        changes["connection_id"] = connection_id
    changes = {k: v for k, v in changes.items() if getattr(dataset, k) != v}
    if changes:
        for name, value in changes.items():
            setattr(dataset, name, value)
        changed = sorted(changes)
        record(
            db,
            grant.org_id,
            grant.caller,
            "dataset.updated",
            dataset,
            name=dataset.name,
            changed=changed,
        )
        await db.commit()
    return (await _shown(db, dataset))[0]


@router.delete("/datasets/{dataset_id}", status_code=204)
async def delete_dataset(
    grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_WRITE)],
    db: Db,
    confirm: Annotated[str, Query(description="The name of the dataset")],
) -> None:
    """Delete a dataset with its items and their labels. Connected buckets are not touched."""
    if confirm != grant.row.name:
        raise Problem(422, "wrong_name", f"Type the name of the dataset, {grant.row.name!r}")
    remove(db, grant.row, grant.caller)
    await db.commit()


@router.post("/datasets/{dataset_id}/items/query")
async def query_items(
    body: ItemQuery, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)], db: Db
) -> Page[ItemOut]:
    """List items that match a filter."""
    found, more = await items.find_items(
        db,
        grant.row.id,
        body.filter,
        sort=body.sort,
        after=body.after,
        offset=body.offset,
        limit=body.limit,
    )
    sounds = await sounds_of(db, found)
    return Page(items=[await item_out(i, sounds.get(i.id)) for i in found], next=more)


@router.post("/datasets/{dataset_id}/items/count")
async def count_items(
    body: ItemFilter, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)], db: Db
) -> Affected:
    """Count the items that match a filter."""
    return Affected(count=await items.count_items(db, grant.row.id, body))


@router.post("/datasets/{dataset_id}/items", status_code=201)
async def add_items(
    body: ItemsIn, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_WRITE)], db: Db
) -> ItemsAdded:
    """Add items, or update those whose key exists. Size and thumbnails follow in a job."""
    added = await items.add_items(db, grant.row, body.items)
    await db.commit()
    return added


@router.post("/datasets/{dataset_id}/items/edit")
async def edit_items(
    body: ItemsEdit, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_WRITE)], db: Db
) -> ItemsEdited:
    """Tag, describe or delete many items at once. Large selections are changed in a job.

    Deleting items also deletes their tasks and labels in every project.
    """
    count, job, undo = await datasets.edit_items(
        db, grant.row, body.items, body.action, body.tags, body.metadata, grant.caller
    )
    await db.commit()
    return ItemsEdited(count=count, job=JobOut.model_validate(job) if job else None, undo=undo)


@router.post("/datasets/{dataset_id}/items/restore", status_code=204)
async def restore_items(
    body: ItemsRestore, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_WRITE)], db: Db
) -> None:
    """Take back an edit of many items, with the undo that the edit returned."""
    await datasets.change_items(db, grant.row, body.items, grant.caller)
    await db.commit()


@router.post("/datasets/{dataset_id}/items/matching")
async def get_matching_items(
    body: ItemsMatching, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)], db: Db
) -> list[uuid.UUID]:
    """Say which of some items match a filter, such as those selected before a change."""
    where = items.conditions(grant.row.id, body.filter)
    return list(await db.scalars(select(Item.id).where(Item.id.in_(body.item_ids), *where)))


@router.post("/datasets/{dataset_id}/items/usage")
async def get_usage(
    body: Selection, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)], db: Db
) -> SelectionUsage:
    """Say what some items are and what depends on them, before somebody uses or deletes them."""
    usage = await datasets.usage_of(db, grant.row, body)
    projects = select(Project).where(Project.id.in_(usage.projects)).order_by(Project.name)
    return SelectionUsage(
        items=usage.items,
        kinds=usage.kinds,
        tasks=usage.tasks,
        worked_on=usage.worked_on,
        labels=usage.labels,
        tags=usage.tags,
        looks=usage.looks,
        projects=[
            SelectionProject(id=p.id, name=p.name, items=usage.projects[p.id])
            for p in (await db.scalars(projects) if grant.can(P.PROJECTS_ALL) else [])
        ],
    )


@router.post("/datasets/{dataset_id}/items/tags")
async def get_tags(
    body: Selection, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)], db: Db
) -> SelectionTags:
    """Say how some items are tagged, such as to make a question of their tags."""
    return SelectionTags.model_validate(await datasets.tags_of(db, grant.row, body))


@router.post("/datasets/{dataset_id}/items/list.csv", response_class=StreamingResponse)
async def download_items_csv(
    body: Selection, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)], db: Db
) -> StreamingResponse:
    """Download a list of items for a spreadsheet: names, tags, sizes, dates and metadata."""
    dataset = grant.row
    db.expunge(dataset)
    await db.close()  # writing the list opens its own connections, a page at a time
    headers = {"Content-Disposition": 'attachment; filename="items.csv"'}
    lines = listing.items_csv(dataset, body)
    return StreamingResponse(lines, media_type="text/csv", headers=headers)


@router.get("/datasets/{dataset_id}/kinds")
async def get_kinds(
    grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)], db: Db
) -> list[evenly.KindsBy]:
    """Return what the same number of each can be taken of: tags, folders, and so on."""
    return await evenly.choices(db, grant.row)


@router.post("/datasets/{dataset_id}/items/spread")
async def get_spread(
    body: ToLabel, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)], db: Db
) -> evenly.Spread:
    """Say how many of each kind a sample with the same number of each would have."""
    if not body.evenly:
        raise Problem(422, "invalid", "Say with evenly what to take the same number of")
    return await evenly.spread_of(db, grant.row, body)


def _most_mb() -> int:
    most = int(cfg_get("server", "max_upload_mb"))
    return min(most, _MOST_IN_ONE_PUT) if own().direct else most


@router.post("/datasets/{dataset_id}/uploads/check")
async def check_uploads(
    body: UploadsCheck, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_WRITE)], db: Db
) -> list[UploadVerdict]:
    """Say for each file, in the same order, whether uploading it makes sense.

    A file is the same when the dataset has one of that name and size. Send the folder again after
    an interruption, and only what is missing is new.
    """
    names = [f.name for f in body.files]
    found = await db.execute(
        select(Item.key, Item.size_bytes).where(
            Item.dataset_id == grant.row.id, Item.key.in_(names), Item.state != ItemState.FAILED
        )
    )
    there = {key: size for key, size in found}
    return await asyncio.to_thread(_verdicts, body.files, there)


@router.post("/orgs/{org_id}/uploads/check")
async def check_org_uploads(
    body: UploadsCheck,
    grant: Annotated[Grant[Organization], allow(Organization, P.DATA_WRITE)],
) -> list[UploadVerdict]:
    """Say for each file, in the same order, whether it can become an item of a new dataset."""
    return await asyncio.to_thread(_verdicts, body.files, {})


def _verdicts(files: list[UploadFile], there: dict[str, int | None]) -> list[UploadVerdict]:
    """Judge files by their names and sizes, and by the sizes of the items there are already."""
    most = _most_mb() * 1024**2
    tables: dict[tuple[str, str], str | None] = {}
    others: dict[str, str | None] = {}
    for file in files:
        if file.start and (place := _place_and_suffix(file.name))[1] in sheets.SUFFIXES:
            whole = len(file.start) >= file.size
            kind = tables.setdefault(place, sheets.recognized(file.start, place[1], whole=whole))
            others.setdefault(place[1], kind)

    def measured(file: UploadFile) -> str | None:
        """What the first table beside a file says, or else the first with that ending."""
        place = _place_and_suffix(file.name)
        return tables.get(place, others.get(place[1]))

    def verdict(file: UploadFile) -> str:
        if not (imports.labelable(file.name) or measured(file)):
            return "unsupported"
        if file.size > most:
            return "too_large"
        if file.name not in there:
            return "new"
        return "same" if there[file.name] in (None, file.size) else "changed"

    def judged(file: UploadFile) -> UploadVerdict:
        time = measured(file)
        modality = Modality.SERIES if time else modality_of(media_type_of(file.name))
        return UploadVerdict(verdict=verdict(file), modality=modality, has_time=time != "untimed")

    return [judged(f) for f in files]


def _place_and_suffix(name: str) -> tuple[str, str]:
    path = PurePosixPath(name)
    return str(path.parent), path.suffix.lower()


@router.post("/datasets/{dataset_id}/uploads", status_code=201)
async def start_uploads(
    body: UploadsIn, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_WRITE)], db: Db
) -> list[UploadTarget]:
    """Get addresses to upload files to. PUT each file there, then add it with its uri.

    Send the headers of the answer with the file. Files that are not added within two days are
    deleted.
    """
    files = body.files
    if body.only_new:
        known = await datasets.known_files(db, grant.row, [f.name for f in files])
        files = [f for f in files if f.name not in known or known[f.name] not in (None, f.size)]
    return await _targets(db, grant.org_id, str(grant.row.id), files)


@router.post("/orgs/{org_id}/uploads", status_code=201)
async def start_org_uploads(
    body: UploadsIn,
    grant: Annotated[Grant[Organization], allow(Organization, P.DATA_WRITE)],
    db: Db,
) -> list[UploadTarget]:
    """Get addresses for files that belong to no dataset, such as labels to import.

    They work like those of a dataset, and the files are deleted after two days.
    """
    return await _targets(db, grant.org_id, "uploads", body.files)


@router.post("/datasets/{dataset_id}/scans", status_code=201)
async def receive_scans(
    name: Annotated[str, Query(max_length=1024, description="Of a ZIP, it becomes the folder")],
    request: Request,
    grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_WRITE)],
    db: Db,
) -> ScansReceived:
    """Send DICOM or NIfTI files: a TAR of some of a folder, a ZIP, or a single file, as the body.

    The names, numbers, dates and places in them are taken out before anything is stored. Send the
    files of a large folder in several requests, then start one import with the source scans and
    all of the uris. It finds which files are one scan.
    """
    dataset_id, org_id = grant.row.id, grant.org_id
    await db.close()  # a slow upload must not hold a database connection
    most = int(cfg_get("server", "max_upload_mb")) * 1024**2
    with (
        tempfile.SpooledTemporaryFile(_SCANS_IN_MEMORY) as sent,
        tempfile.TemporaryDirectory(prefix="oa-scans-") as folder,
    ):
        async for chunk in request.stream():
            if sent.tell() + len(chunk) > most:
                raise Problem(413, "too_large", f"Send at most {most // 1024**2:,} MB at once")
            await asyncio.to_thread(sent.write, chunk)
        sent.seek(0)
        parcel = Path(folder) / "scans.zip"
        try:
            index = await asyncio.to_thread(scans.receive, sent, name, parcel)
        except BadFile as exc:
            raise Problem(422, "no_scan", str(exc)) from exc
        ((_, uri),) = await datasets.prepare_uploads(db, org_id, str(dataset_id), [parcel.name])
        await db.commit()
        await store_file(uri.removeprefix(UPLOADS), parcel, "application/zip")
    return ScansReceived(
        uri=uri, files=len(index.entries), left_out=index.left_out, skipped=index.skipped
    )


async def _targets(
    db: AsyncSession, org_id: uuid.UUID, folder: str, files: list[UploadFile]
) -> list[UploadTarget]:
    if not files:
        return []
    most = _most_mb()
    for file in files:
        if file.size > most * 1024**2:
            size = f"{file.size / 1024**2:,.0f} MB"
            raise Problem(413, "too_large", f"{file.name} has {size}. Files may have {most:,} MB")
    prepared = await datasets.prepare_uploads(db, org_id, folder, [f.name for f in files])
    await db.commit()
    return [
        UploadTarget(
            name=file.name,
            url=url,
            headers=upload_headers(file.media_type or media_type_of(file.name)),
            uri=uri,
        )
        for file, (url, uri) in zip(files, prepared, strict=True)
    ]


@router.post("/datasets/{dataset_id}/imports", status_code=202)
async def start_import(
    body: ImportIn, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_WRITE)], db: Db
) -> JobOut:
    """Import many items in the background. Running the same import again adds only new ones.

    The result of the job has the numbers created, updated and failed, the files that were
    skipped by type, the first 50 errors with their row, and notes about the import as a whole.
    """
    dataset = grant.row
    connection = await connection_of(db, dataset)
    wanted = body.model_dump(mode="json")
    imports.check(wanted, dataset.org_id, connection)
    uris = [*filter(None, [wanted.get("uri")]), *wanted.get("uris", [])]
    await need_uploads(dataset.org_id, [uri for uri in uris if uri.startswith(UPLOADS)])
    job = enqueue(
        db,
        "dataset.import",
        {"dataset_id": str(dataset.id), "import": wanted},
        org_id=dataset.org_id,
        created_by=grant.user.id,
        # The files of a scan are here, and somebody waits to see them as one.
        priority=5 if wanted["source"] == "scans" else 0,
    )
    record(db, dataset.org_id, grant.caller, "dataset.imported", dataset, source=body.source)
    await db.commit()
    return JobOut.model_validate(job)


@router.post("/datasets/{dataset_id}/imports/preview")
async def preview_import(
    body: ImportIn, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_WRITE)], db: Db
) -> imports.ImportPreview:
    """Try an import on its first rows and say what each column becomes. Nothing is added.

    For a bucket, count the files that match, for up to eight seconds.
    """
    connection = await connection_of(db, grant.row)
    wanted = body.model_dump(mode="json")
    imports.check(wanted, grant.org_id, connection)
    await db.close()  # reading files elsewhere must not hold a database connection
    return await imports.preview(wanted, grant.org_id, connection, grant.row)


@router.post("/orgs/{org_id}/imports/preview")
async def preview_new_dataset(
    body: FileImport,
    grant: Annotated[Grant[Organization], allow(Organization, P.DATA_WRITE)],
    db: Db,
) -> imports.ImportPreview:
    """Try an import of a file on its first rows, before there is a dataset for them."""
    wanted = body.model_dump(mode="json")
    imports.check(wanted, grant.org_id, None)
    await db.close()
    return await imports.preview(wanted, grant.org_id, None)


@router.get("/datasets/{dataset_id}/facets")
async def get_facets(
    grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)], db: Db
) -> Facets:
    """Return what the items of a dataset can be filtered by."""
    found = await datasets.find_facets(db, grant.row)
    return Facets(
        tags=found.tags,
        metadata=[Facet(field=name, values=values) for name, values in found.metadata.items()],
        numbers=[SignalRange(name=name, **vars(s)) for name, s in found.numbers.items()],
        signals=[SignalRange(name=name, **vars(s)) for name, s in found.signals.items()],
    )


@router.post("/datasets/{dataset_id}/search")
async def search_items(
    body: SearchIn, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)], db: Db
) -> list[SearchHit]:
    """Find items by meaning, with a connected model that makes embeddings or the built-in ones."""
    dataset = grant.row
    if body.item_id:
        wanted = await search.item_vector(db, dataset.org_id, body.item_id, body.way)
        # One more, because an item is always the closest to itself.
        found = await search.nearest(db, dataset.id, wanted, body.limit + 1, body.filter)
    else:
        found = await search.described(
            db, dataset, body.text or "", body.limit, body.filter, body.way
        )
    hits = {hit.item_id: hit for hit in found if hit.item_id != body.item_id}
    items = await _items_out(db, list(hits)[: body.limit])
    return [SearchHit(item=i, way=hits[i.id].way, score=hits[i.id].score) for i in items]


@router.get("/datasets/{dataset_id}/index")
async def get_index(
    grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)], db: Db
) -> IndexState:
    """Say whether a dataset can be searched by meaning, and how much of it."""
    ways = await search.index_of(db, grant.row)
    return IndexState(
        model=ways[0].model if ways else None,
        indexed=sum(way.indexed for way in ways),
        possible=sum(way.possible for way in ways),
        ways=[IndexedWay(**vars(way)) for way in ways],
    )


@router.post("/datasets/{dataset_id}/index", status_code=202)
async def index_dataset(
    grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_WRITE)],
    db: Db,
    way: Annotated[
        Way | None,
        Query(
            description="How items are compared. Without it, in every way for which one processor "
            "needs less than an hour"
        ),
    ] = None,
) -> JobOut:
    """Compute the embeddings that search needs, for items that have none yet."""
    dataset = grant.row
    await search.embedders_for(db, dataset, [way] if way else tuple(Way))
    job = await search.index_soon(db, dataset, grant.user.id, way)
    await db.commit()
    return JobOut.model_validate(job)


@router.post("/datasets/{dataset_id}/patients", status_code=202)
async def link_patients(
    grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_WRITE)], db: Db
) -> JobOut:
    """Find the scans of each patient, and show each of them beside the others in the editor.

    This happens by itself when scans are added. Afterwards their metadata has series_name, such as
    FLAIR or CT, and days_since_first_scan. What people wrote there or beside an item stays.
    """
    job = await patients.link_soon(db, grant.row, by=grant.user.id, everything=True)
    await db.commit()
    return JobOut.model_validate(job)


@router.get("/datasets/{dataset_id}/duplicates")
async def find_duplicates(
    grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)],
    db: Db,
    exact: Annotated[bool | None, Query(description="Only copies, or only look-alikes")] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    offset: Annotated[int, Query(ge=0, description="Leave out this many groups")] = 0,
    since: Annotated[
        uuid.UUID | None,
        Query(description="Only groups with an item that has this id or a later one"),
    ] = None,
) -> Duplicates:
    """Find items that are the same file, and images that look almost the same.

    The first item of a group is the best one to keep: one with labels, else the largest, else the
    oldest. The largest groups come first. Groups that somebody decided to keep are left out.
    """
    groups = await search.duplicates(db, grant.row.id, exact=exact, since=since)
    shown = groups[offset : offset + limit]
    items = {i.id: i for i in await _items_out(db, [i for g in shown for i in g.ids])}
    return Duplicates(
        groups=[
            DuplicateGroup(
                exact=g.exact,
                count=g.count,
                items=[items[i] for i in g.ids if i in items],
                stay=[i for i in g.ids if i in g.stays],
            )
            for g in shown
        ],
        group_count=len(groups),
        # Look-alikes are counted without their copies.
        spare=sum(g.count - len(g.stays) for g in groups),
    )


@router.get("/datasets/{dataset_id}/duplicates/count")
async def count_duplicates(
    grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)],
    db: Db,
    since: Annotated[uuid.UUID, Query(description="The first_id that adding items returned")],
) -> DuplicatesCount:
    """Say how many of the items that came last the dataset had already, also under other names."""
    return DuplicatesCount.model_validate(await search.known_before(db, grant.row, since))


@router.post("/datasets/{dataset_id}/duplicates/spare")
async def count_spare_duplicates(
    body: DuplicatesChoice, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)], db: Db
) -> Affected:
    """Count the duplicates that an edit with the same choice would tag or delete."""
    spare = await search.spare_ones(db, grant.row.id, body.exact, body.keep, body.since)
    return Affected(count=len(spare))


@router.post("/datasets/{dataset_id}/duplicates/keep")
async def keep_duplicates(
    body: DuplicatesKeep, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_WRITE)], db: Db
) -> DuplicatesKept:
    """Keep all of a group. It is not a group of duplicates any more until another file joins it."""
    before = await search.keep_duplicates(db, grant.row, body.item_ids, grant.caller)
    await db.commit()
    return DuplicatesKept(undo=before)


@router.post("/datasets/{dataset_id}/duplicates/unkeep", status_code=204)
async def unkeep_duplicates(
    body: DuplicatesUnkeep, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_WRITE)], db: Db
) -> None:
    """Take back that a group was kept, with the undo that this returned."""
    await search.unkeep_duplicates(db, grant.row, body.items, grant.caller)
    await db.commit()


@router.post("/datasets/{dataset_id}/duplicates/edit")
async def edit_duplicates(
    body: DuplicatesEdit, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_WRITE)], db: Db
) -> ItemsEdited:
    """Tag or delete all duplicates, and keep one item of each group or those in keep."""
    count, job = await search.edit_duplicates(
        db, grant.row, body.exact, body.action, body.tags, body.keep, body.since, grant.caller
    )
    await db.commit()
    return ItemsEdited(count=count, job=JobOut.model_validate(job) if job else None)


@router.get("/items/{item_id}")
async def get_item(grant: Annotated[Grant[Item], allow(Item, P.DATA_READ)], db: Db) -> ItemDetail:
    """Return an item with a link to its file."""
    return await _detail(db, grant)


@router.patch("/items/{item_id}")
async def update_item(
    body: ItemPatch, grant: Annotated[Grant[Item], allow(Item, P.DATA_WRITE)], db: Db
) -> ItemDetail:
    """Change the tags or metadata of an item."""
    item = grant.row
    changes = body.model_dump(exclude_unset=True, exclude_none=True)
    if "tags" in changes:
        item.tags = changes["tags"]
    if "metadata" in changes:
        item.meta = changes["metadata"]
    if changes:
        changed = sorted(changes)
        record(db, grant.org_id, grant.caller, "item.updated", item, key=item.key, changed=changed)
    detail = await _detail(db, grant)
    await db.commit()
    return detail
