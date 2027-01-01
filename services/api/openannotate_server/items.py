"""Items: adding them to datasets, finding them, and showing them in lists.

Imports, uploads, batches and exports all choose and add items through this module.
"""

import contextlib
import copy
import json
import math
import mimetypes
import re
import uuid
from collections import Counter
from collections.abc import Collection, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from pathlib import PurePosixPath
from typing import Annotated, Any, Self

from pydantic import Base64Bytes, Field, ValidationError, model_validator
from sqlalchemy import (
    Boolean,
    ColumnElement,
    Float,
    Select,
    Text,
    and_,
    case,
    cast,
    delete,
    exists,
    false,
    func,
    literal_column,
    or_,
    select,
    text,
    true,
    update,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.alike import Way
from openannotate_server.labels import ChatContent, Milliseconds, Modality
from openannotate_server.models import (
    Batch,
    Dataset,
    Item,
    ItemEmbedding,
    ItemState,
    Job,
    JobState,
    MapPoint,
    Project,
    ProjectDataset,
    StorageConnection,
    Task,
    new_id,
)
from openannotate_server.queue import enqueue
from openannotate_server.schemas import In, Moment, Out
from openannotate_server.storage import UPLOADS, is_upload_of, item_link, link, locate, own

Scalar = str | bool | int | float

# What the mimetypes module does not know, or gets wrong for us.
_MEDIA_TYPES = {
    ".pcd": "application/x-pcd",
    ".ply": "application/x-ply",
    ".las": "application/x-las",
    ".laz": "application/x-las",
    ".bin": "application/x-kitti-points",
    ".zip": "application/zip",
    ".jsonl": "application/x-ndjson",
    ".parquet": "application/vnd.apache.parquet",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".heic": "image/heic",
    ".heif": "image/heic",
    ".jp2": "image/jp2",
    ".j2k": "image/jp2",
    ".svs": "image/tiff",
    ".ndpi": "image/tiff",
    ".btf": "image/tiff",
    ".tf8": "image/tiff",
    ".psd": "image/vnd.adobe.photoshop",
    ".tga": "image/x-tga",
    ".flac": "audio/flac",
    ".m4a": "audio/mp4",
    ".opus": "audio/ogg",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".wma": "audio/x-ms-wma",
    ".amr": "audio/amr",
    ".caf": "audio/x-caf",
    ".mkv": "video/x-matroska",
    ".m4v": "video/mp4",
    ".ogv": "video/ogg",
    ".wmv": "video/x-ms-wmv",
    ".flv": "video/x-flv",
    ".mxf": "video/mxf",
    ".ts": "video/mp2t",
    ".mts": "video/mp2t",
    ".m2ts": "video/mp2t",
    ".3gp": "video/3gpp",
    ".md": "text/markdown",
    ".html": "text/html",
    ".htm": "text/html",
    ".eml": "message/rfc822",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".odt": "application/vnd.oasis.opendocument.text",
    ".edf": "application/x-edf",
    ".bdf": "application/x-edf",
    ".hea": "application/x-wfdb",
    ".dcm": "application/dicom",
    ".dicom": "application/dicom",
    ".ima": "application/dicom",
    ".nii": "application/x-nifti",
}
_SERIES = {"application/x-edf", "application/x-wfdb"}
# Texts whose words media/written.py takes out.
WRITTEN = {_MEDIA_TYPES[suffix] for suffix in (".html", ".eml", ".docx", ".odt")}
_VOLUMES = {"application/dicom", "application/x-nifti"}
_POINTCLOUDS = {"application/x-pcd", "application/x-ply", "application/x-las"} | {
    "application/x-kitti-points",
    "application/zip",  # the scans of a drive, see media/drives.py
}
# Files are measured this many at a time, so one bad file delays few others, and before most other
# work, so that people soon see what they added.
_PROCESS_TOGETHER = 50
_PROCESS_PRIORITY = 10
# The job that makes the map of a dataset, see maps.py. It starts by itself for datasets up to this
# size, when no items came for a while, or after the longest time that people should wait for it.
MAP = "dataset.map"
MAP_BY_ITSELF = 20_000
MAP_LATER = -20  # the priority of a map that nobody asked for, so that all other work comes first
_MAP_AFTER, _MAP_AT_MOST_AFTER = timedelta(seconds=45), timedelta(minutes=10)
# How many of the newest items are gone through before a filter counts as one that few match.
# Fewer when words are looked for: reading so many long texts would take a second.
_STRETCH, _STRETCH_OF_TEXTS = 10_000, 1000

# The unique index on keys holds at most 2,704 bytes, and the dataset takes some of them.
_MAX_KEY_BYTES = 2600
_MAX_TAG_LENGTH = 200

# Tables without types, such as CSV files, bring numbers as text. A zero in front makes it an id.
NUMBER = r"^-?(0|[1-9]\d*)(\.\d+)?$"
_LONGEST_NUMBER = 300  # a float ends at 308 digits

# Written out, because Postgres uses a partial index only for a query that repeats its condition.
IS_UPLOAD = text(f"items.uri LIKE '{UPLOADS}%'")
# What people can read in a text, a chat or a PDF, without the field names around it. migrate.py
# builds an index on exactly this expression, for the items that have any.
HAS_TEXT = "(items.content IS NOT NULL OR items.file_text IS NOT NULL)"
ITEM_TEXT = r"""
coalesce(items.file_text, CASE
WHEN jsonb_typeof(items.content -> 'text') = 'string' THEN items.content ->> 'text'
ELSE replace((
    jsonb_path_query_array(items.content, '$.**.content ? (@.type() == "string")')
    || jsonb_path_query_array(items.content, '$.**.text ? (@.type() == "string")')
    || jsonb_path_query_array(items.content, '$.**.arguments ? (@.type() == "string")')
    || jsonb_path_query_array(items.content, '$.reference ? (@.type() == "string")')
    || jsonb_path_query_array(items.content, '$.topic ? (@.type() == "string")')
)::text, '\"', '"') END)
""".strip()


# The uploaded videos and pictures that a chat shows, and the uploaded videos beside a recording.
_UPLOADS_INSIDE = literal_column(
    f"""coalesce(
        jsonb_path_query_array(items.content, '$.**.url ? (@ starts with "{UPLOADS}")'),
        jsonb_path_query_array(items.beside, '$[*].uri ? (@ starts with "{UPLOADS}")')
    )""",
    JSONB,
)


class BesideIn(In):
    """Something that editors show along with an item: a camera, or another series of a patient."""

    name: str = Field(
        min_length=1, max_length=100, description='What people see above it, such as "Left camera"'
    )
    uri: str | None = Field(
        None,
        description="Beside a recording over time: the address of a video. Several recordings can "
        "name the same one",
    )
    start_ms: Milliseconds = Field(
        0, description="When in that video the recording begins. Below zero, the video begins later"
    )
    key: str | None = Field(
        None, description="Beside a medical image: the key of another one in the same dataset"
    )
    shift: tuple[float, float, float] | None = Field(
        None,
        description="Beside a medical image: how many millimeters further left, back and up the "
        "same place is in the other one, where the files do not agree on it. People say so in the "
        "editor, by going to the same place in both",
    )

    @model_validator(mode="after")
    def _one_source(self) -> Self:
        if (self.uri is None) == (self.key is None):
            raise ValueError("give either uri or key")
        return self


class ItemIn(In):
    """An item to add. Give uri for a file, or content for text and chats.

    Adding a key that exists updates that item, so an import can safely run again.
    """

    key: str = Field(min_length=1, max_length=1024, description="Path or id, unique in the dataset")
    uri: str | None = Field(None, description="upload://, s3://, gs://, az:// or https:// address")
    content: dict[str, Any] | None = Field(
        None, description='{"text": ...} or a chat: messages, responses, context, reference'
    )
    modality: Modality | None = Field(None, description="Guessed from the file type when omitted")
    media_type: str | None = None
    metadata: dict[str, Any] = {}
    tags: list[str] = []
    beside: list[BesideIn] = Field([], max_length=16, description="What editors show along with it")

    @model_validator(mode="after")
    def _one_source(self) -> Self:
        if (self.uri is None) == (self.content is None):
            raise ValueError("give either uri or content")
        return self


class RowError(Out):
    """Why one row was not added."""

    row: int
    key: str | None
    message: str


class ItemsAdded(Out):
    """What adding items did."""

    created: int
    updated: int
    errors: list[RowError]
    first_id: uuid.UUID | None = Field(
        None, description="The lowest id of the new items. What is added later has a higher one"
    )


class ItemOut(Out):
    """An item, as lists show it."""

    id: uuid.UUID
    dataset_id: uuid.UUID
    key: str
    modality: Modality
    media_type: str
    thumb_url: str | None
    preview: str | None = Field(description="The first words of text and chats")
    reply: str | None = Field(None, description="How the answer in a chat begins")
    sound_url: str | None = Field(None, description="Link to a recording, to play it in a list")
    speech: str | None = Field(
        None, description="How what is said in a recording begins, as a small model understood it"
    )
    width: int | None
    height: int | None
    duration_ms: int | None
    frame_count: int | None = Field(description="Frames of a video, scans of a drive, or slices")
    page_count: int | None
    size_bytes: int | None
    metadata: dict[str, Any]
    signals: dict[str, float] = Field(description="Measured at import, e.g. brightness, sharpness")
    tags: list[str]
    state: ItemState
    error: str | None
    notes: list[str] = Field(description="What to know before opening it, such as missing slices")
    created_at: datetime


class Look(Out):
    """What an item looks like where there is no room for more."""

    modality: Modality
    thumb_url: str | None
    preview: str | None = Field(description="How a text or chat begins, when there is no picture")


class Points(In):
    """Points of a map, such as those that somebody drew a line around."""

    map_id: uuid.UUID
    bits: Base64Bytes = Field(
        description="A bit for every point of the map, 1 for those that are meant. The first point "
        "is the lowest bit of the first byte"
    )


Values = Annotated[
    dict[str, Scalar | list[Scalar]],
    Field(description="Exact values by field of the metadata. Of a list, any one is enough"),
]
Ranges = Annotated[
    dict[str, tuple[float | None, float | None]],
    Field(description="Lowest and highest value by metadata field"),
]


class ItemFilter(In):
    """Which items of a dataset. Every condition must hold."""

    q: str | None = Field(
        None, description="Part of the key, or of what a text, a chat or a PDF says"
    )
    tags: list[str] = Field([], description="Items with all of these tags")
    without_tags: list[str] = []
    modality: Modality | None = None
    state: ItemState | None = None
    metadata: Values = {}
    numbers: Ranges = {}
    signals: dict[str, tuple[float | None, float | None]] = Field(
        {}, description="Lowest and highest value by signal"
    )
    in_project: uuid.UUID | None = None
    not_in_project: uuid.UUID | None = None
    used: bool | None = Field(None, description="Whether any project has the item")
    added_after: Moment | None = None
    added_before: Moment | None = None
    points: Points | None = Field(None, description="Items at these points of the map")


class Selection(In):
    """Items to act on: by id, or everything a filter matches, optionally a random sample."""

    item_ids: list[uuid.UUID] | None = Field(None, max_length=10_000)
    filter: ItemFilter | None = None
    sample: int | None = Field(None, ge=1, description="Take this many at random")

    @model_validator(mode="after")
    def _one_way(self) -> Self:
        if (self.item_ids is None) == (self.filter is None):
            raise ValueError("give either item_ids or filter")
        return self


_KINDS = rf"^(tag|folder|region(:({'|'.join(Way)}))?|metadata:.+)$"


class ToLabel(Selection):
    """Items to put into a project."""

    evenly: Annotated[str, Field(pattern=_KINDS)] | None = Field(
        None,
        description="With sample: take the same number of each kind, as far as there are enough. "
        "Kinds are tag, folder, region (the groups of the map that opens first), region: and a way "
        "to compare items, such as region:voice, or metadata: and a field. Of pictures that look "
        "almost the same, one is taken as long as its kind has others",
    )

    @model_validator(mode="after")
    def _has_a_size(self) -> Self:
        if self.evenly and not self.sample:
            raise ValueError("evenly needs sample: how many items to take in all")
        return self


# --- Finding -----------------------------------------------------------------------------


def part_of(words: str) -> str:
    """Return the pattern for a text with these words in it. Wildcards in them mean themselves."""
    escaped = words.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def contains(column: Any, words: str) -> ColumnElement[bool]:
    """Match part of a text, whatever its case."""
    return column.ilike(part_of(words), escape="\\")


def says(words: str) -> ColumnElement[bool]:
    """Match items that have these words in their key, or in their text, chat or PDF."""
    key: Any = Item.key
    written: Any = literal_column(f"({ITEM_TEXT})", Text)
    if not re.search(r"[^\W_]{3}", words):
        # The search indexes are made of three letters in a row. For less, Postgres would go
        # through all of the index, unless it does not recognize what is indexed.
        key, written = key.concat(""), written.concat("")
    return or_(
        contains(key, words), and_(literal_column(HAS_TEXT, Boolean), contains(written, words))
    )


def tagged(tags: Sequence[str], without: Sequence[str]) -> list[ColumnElement[bool]]:
    """Match items with all of some tags, and with none of others."""
    return [
        *([Item.tags.contains(tags)] if tags else []),
        *([~Item.tags.overlap(without)] if without else []),
    ]


def described_as(metadata: Values, numbers: Ranges) -> list[ColumnElement[bool]]:
    """Match items with these values in their metadata, and with numbers in these ranges."""
    found: list[ColumnElement[bool]] = []
    for name, wanted in metadata.items():
        values = wanted if isinstance(wanted, list) else [wanted]
        found.append(or_(*(Item.meta.contains({name: value}) for value in values)))
    for name, ends in numbers.items():
        number = _number(name)
        found.append(and_(number.is_not(None), _between(number, *ends)))
    return found


def conditions(dataset_id: uuid.UUID, f: ItemFilter) -> list[ColumnElement[bool]]:
    """Return a filter as SQL conditions on Item."""
    found: list[ColumnElement[bool]] = [Item.dataset_id == dataset_id]
    if f.q:
        found.append(says(f.q))
    found += tagged(f.tags, f.without_tags)
    if f.modality:
        found.append(Item.modality == f.modality)
    if f.state:
        found.append(Item.state == f.state)
    found += described_as(f.metadata, f.numbers)
    for name, ends in f.signals.items():
        found.append(_between(Item.signals[name].as_float(), *ends))
    in_project = exists().where(Task.item_id == Item.id)
    if f.in_project:
        found.append(in_project.where(Task.project_id == f.in_project))
    if f.not_in_project:
        found.append(~in_project.where(Task.project_id == f.not_in_project))
    if f.used is not None:
        found.append(in_project if f.used else ~in_project)
    if f.added_after:
        found.append(Item.created_at >= f.added_after)
    if f.added_before:
        found.append(Item.created_at < f.added_before)
    if f.points:
        found.append(is_at(Item.id, f.points))
    return found


def _number(name: str) -> ColumnElement[Any]:
    """Return a metadata field as a number, or null where it is none."""
    value = Item.meta[name]
    is_text = and_(value.astext.regexp_match(NUMBER), func.length(value.astext) < _LONGEST_NUMBER)
    return case(
        (func.jsonb_typeof(value) == "number", cast(value, Float)),
        (is_text, cast(value.astext, Float)),
    )


def is_at(item_id: ColumnElement[uuid.UUID], points: Points) -> ColumnElement[bool]:
    """Match the items at some points of a map.

    Combine it with the dataset or project that the caller may read: the map may be of another.
    """
    is_known = MapPoint.n < 8 * len(points.bits)  # get_bit fails for a point without a bit
    is_meant = case((is_known, func.get_bit(points.bits, MapPoint.n) == 1), else_=false())
    at = select(MapPoint.item_id).where(MapPoint.map_id == points.map_id, is_meant)
    return item_id.in_(at)


def _between(
    value: ColumnElement[Any], low: float | None, high: float | None
) -> ColumnElement[bool]:
    return and_(
        true(),
        *([value >= low] if low is not None else []),
        *([value <= high] if high is not None else []),
    )


def selected(dataset_id: uuid.UUID, selection: Selection) -> Select[tuple[uuid.UUID]]:
    """Return a query for the ids of the selected items. Ids of other datasets match nothing."""
    if selection.filter is None:
        where = [Item.dataset_id == dataset_id, Item.id.in_(selection.item_ids or [])]
    else:
        where = conditions(dataset_id, selection.filter)
    query = select(Item.id).where(and_(*where))
    return query.order_by(func.random()).limit(selection.sample) if selection.sample else query


async def find_items(
    db: AsyncSession,
    dataset_id: uuid.UUID,
    f: ItemFilter,
    *,
    sort: str | None = None,
    after: uuid.UUID | None = None,
    offset: int = 0,
    limit: int = 100,
) -> tuple[list[Item], uuid.UUID | None]:
    """Return a page of the items a filter matches, and the last id when there are more.

    Args:
        db: The session of the request.
        dataset_id: Where to look.
        f: What to look for.
        sort: A signal or metadata: and a field, with - for descending, or name or -name or
            oldest. Items without the value come last. None is newest first.
        after: The last id of the previous page. Only without sort.
        offset: How many items to pass over.
        limit: The size of the page.
    """
    where = conditions(dataset_id, f)
    if sort or offset:
        ids = select(Item.id).where(*where).order_by(*_order(sort))
        found = (await db.scalars(ids.offset(offset).limit(limit + 1))).all()
    else:
        stretch = _STRETCH_OF_TEXTS if f.q else _STRETCH
        found = await _newest(db, dataset_id, where, after, limit + 1, stretch)
    page = found[:limit]
    # Ids first: they come from an index alone, and sorting them is cheaper than sorting rows.
    rows = {row.id: row for row in await db.scalars(select(Item).where(Item.id.in_(page)))}
    return [rows[i] for i in page if i in rows], page[-1] if len(found) > limit else None


def _order(sort: str | None) -> list[ColumnElement[Any]]:
    if sort is None:
        return [Item.id.desc()]
    if sort == "oldest":
        return [Item.id.asc()]
    name = sort.removeprefix("-")
    if name == "name":
        return [Item.key.desc() if sort.startswith("-") else Item.key.asc()]
    field = name.removeprefix("metadata:")
    # Of metadata, numbers come before texts, as 10 is after 9 and not after 1.
    values = [_number(field), Item.meta[field].astext]
    if field == name:
        values = [Item.signals[name].as_float()]
    order = [v.desc() if sort.startswith("-") else v.asc() for v in values]
    return [*(o.nulls_last() for o in order), Item.id.desc()]


async def _newest(
    db: AsyncSession,
    dataset_id: uuid.UUID,
    where: list[ColumnElement[bool]],
    after: uuid.UUID | None,
    limit: int,
    stretch: int,
) -> Sequence[uuid.UUID]:
    """Return the newest ids that match, by the way that is fast for this filter.

    What many items match is found at once by going through the newest ones. What few match has to
    be looked up and then sorted. Postgres often guesses wrong which of the two it is, and then
    reads the whole dataset one by one. So this tries the first way for a short stretch.
    """
    older = [Item.id < after] if after else []
    newest = select(Item.id).order_by(Item.id.desc())
    of_dataset = newest.where(Item.dataset_id == dataset_id, *older)
    if len(where) == 1:  # nothing but the dataset
        return (await db.scalars(of_dataset.limit(limit))).all()
    near = of_dataset.limit(stretch).subquery()
    query = _one_by_one(near.c.id, where).order_by(near.c.id.desc())
    found = (await db.scalars(query.limit(limit))).all()
    if len(found) == limit or not await db.scalar(of_dataset.offset(stretch).limit(1)):
        return found
    # Without going through an index in order, Postgres looks matches up and sorts them. Without
    # nested loops, it reads the tasks of not_in_project once and not item by item.
    await _let_postgres(db, enable_indexscan=False, enable_nestloop=False)
    found = (await db.scalars(newest.where(*where, *older).limit(limit))).all()
    await _let_postgres(db, enable_indexscan=True, enable_nestloop=True)
    return found


def _one_by_one(
    ids: ColumnElement[uuid.UUID], where: Sequence[ColumnElement[bool]]
) -> Select[tuple[uuid.UUID]]:
    """Select those of some ids whose items match, by looking at one after the other.

    With offset 0, Postgres cannot begin with all items that match, which can be very many.
    """
    fits = select(true()).where(Item.id == ids, *where).offset(0).lateral()
    return select(ids).join(fits, true())


async def plan_for_words(db: AsyncSession, first: Select[tuple[uuid.UUID]], words: str) -> None:
    """Have Postgres find all items with these words in the way that is quick for them.

    The index is quick for words that few have. For others it is quicker to read all texts, several
    at the same time. The first items show which it is, until the transaction ends.
    """
    near = first.limit(200).subquery()
    found = (await db.scalars(_one_by_one(near.c[0], [says(words)]))).all()
    await _let_postgres(db, enable_bitmapscan=len(found) < 10)


async def _let_postgres(db: AsyncSession, **ways: bool) -> None:
    """Allow or avoid ways to run queries, until the transaction ends."""
    settings = [func.set_config(name, "on" if on else "off", True) for name, on in ways.items()]
    await db.execute(select(*settings))


async def count_items(db: AsyncSession, dataset_id: uuid.UUID, f: ItemFilter) -> int:
    """Count the items that a filter matches."""
    if f.q:
        newest = select(Item.id).where(Item.dataset_id == dataset_id).order_by(Item.id.desc())
        await plan_for_words(db, newest, f.q)
    return await db.scalar(select(func.count(Item.id)).where(*conditions(dataset_id, f))) or 0


# --- Showing -----------------------------------------------------------------------------


def signals_in(content: dict[str, Any]) -> dict[str, float]:
    """Return how long a text or chat is, to find the short and the long ones."""
    if isinstance(content.get("text"), str):
        return {"characters": len(content["text"])}
    return {"messages": len(content.get("messages") or [])}


def preview_of(content: dict[str, Any] | None) -> str | None:
    """Return the first words of a text, or what a chat is about."""
    if not content:
        return None
    if isinstance(content.get("text"), str):
        return content["text"][:280]
    asked = [m for m in content.get("messages") or [] if m.get("role") == "user"]
    if (topic := content.get("topic")) or (topic is not None and not asked):
        return str(topic)[:280] or "A free conversation"
    return _first_words([*reversed(asked), *(content.get("responses") or [])])


def reply_of(content: dict[str, Any] | None) -> str | None:
    """Return how the answer to what preview_of returns begins, the first one of several."""
    messages = (content or {}).get("messages") or []
    asked = [n for n, m in enumerate(messages) if m.get("role") == "user" and _first_words([m])]
    if not content or not asked:
        return None
    later = [m for m in messages[asked[-1] + 1 :] if m.get("role") != "user"]
    return _first_words([*later, *(content.get("responses") or [])])


def _first_words(parts: Iterable[dict[str, Any]]) -> str | None:
    """Return how the first of some messages begins that has words."""
    for part in parts:
        said = part.get("content")
        if isinstance(said, list):
            said = " ".join(p.get("text", "") for p in said if isinstance(p, dict))
        if said:
            return str(said)[:280]
    return None


async def connection_of(db: AsyncSession, dataset: Dataset) -> StorageConnection | None:
    """Return the connected bucket of a dataset, if it has one."""
    if dataset.connection_id is None:
        return None
    return await db.get(StorageConnection, dataset.connection_id)


async def format_modalities(db: AsyncSession, project: Project) -> list[Modality]:
    """Return the kinds of data whose file formats a project can use.

    Medical images that are single pictures, such as X-rays, fit into those for pictures as well.
    """
    modality = Modality(project.modality)
    if modality is not Modality.VOLUME:
        return [modality]
    stacks = func.bool_or(Item.frame_count.is_not(None))
    pictures = func.bool_or(Item.frame_count.is_(None) & Item.view_key.is_not(None))
    query = select(stacks, pictures).join(Task, Task.item_id == Item.id)
    has_stacks, has_pictures = (await db.execute(query.where(Task.project_id == project.id))).one()
    return [modality, Modality.IMAGE] if has_pictures and not has_stacks else [modality]


async def thumb_url(item: Item) -> str | None:
    """Return a link to the thumbnail of an item, when it has one."""
    return await link(own(), item.thumb_key) if item.thumb_key else None


async def looks(
    db: AsyncSession, item_ids: Mapping[uuid.UUID, Sequence[uuid.UUID]]
) -> dict[uuid.UUID, list[Look]]:
    """Return up to five pictures for each group of items, or how as many of its texts begin.

    Args:
        db: The session.
        item_ids: The items to choose from for each group, the best first.
    """
    pairs = [(group, item_id) for group, ids in item_ids.items() for item_id in ids]
    rows = await db.execute(
        text("""
            SELECT * FROM (
                SELECT wanted.group_id, items.modality, items.thumb_key, items.content,
                    row_number() OVER best AS n,
                    first_value(items.thumb_key) OVER best IS NOT NULL AS has_pictures
                FROM unnest(CAST(:groups AS uuid[]), CAST(:items AS uuid[]))
                    WITH ORDINALITY AS wanted (group_id, item_id, place)
                JOIN items ON items.id = wanted.item_id
                WHERE items.thumb_key IS NOT NULL OR items.content IS NOT NULL
                WINDOW best AS (
                    PARTITION BY wanted.group_id
                    ORDER BY items.thumb_key IS NULL, wanted.place
                )
            ) AS found
            WHERE n <= 5 AND (thumb_key IS NOT NULL OR NOT has_pictures)
            ORDER BY n
        """),
        {"groups": [group for group, _ in pairs], "items": [item_id for _, item_id in pairs]},
    )
    found: dict[uuid.UUID, list[Look]] = {group: [] for group in item_ids}
    for row in rows:
        picture = await link(own(), row.thumb_key) if row.thumb_key else None
        words = None if picture else preview_of(row.content)
        found[row.group_id].append(Look(modality=row.modality, thumb_url=picture, preview=words))
    return found


async def view_url(item: Item, connection: StorageConnection | None) -> str | None:
    """Return a link to the file an editor should open."""
    if item.view_key:
        return await link(own(), item.view_key)
    if item.modality == Modality.VOLUME or item.media_type == "application/x-edf":
        return None  # the original may say who the patient is
    return await item_link(item.uri, connection) if item.uri else None


@dataclass(frozen=True)
class Sound:
    """What lists show of a recording: a link to play it, and how what is said in it begins."""

    url: str | None = None
    speech: str | None = None


async def sounds_of(db: AsyncSession, items: Iterable[Item]) -> dict[uuid.UUID, Sound]:
    """Return what there is to hear in the recordings among some items, by the id of the item."""
    sounds = [i for i in items if i.modality == Modality.AUDIO and i.uri]
    if not sounds:
        return {}
    begins = select(Item.id, func.left(Item.file_text, 280)).where(Item.file_text != "")
    speech = dict((await db.execute(begins.where(Item.id.in_([i.id for i in sounds])))).all())
    query = select(Dataset.id, StorageConnection).outerjoin(
        StorageConnection, StorageConnection.id == Dataset.connection_id
    )
    found = await db.execute(query.where(Dataset.id.in_({i.dataset_id for i in sounds})))
    connections = dict(found.all())
    found_of = {}
    for item in sounds:
        url = None
        # A bucket that is not connected any more is like a file that is gone.
        with contextlib.suppress(LookupError):
            url = await view_url(item, connections[item.dataset_id])
        found_of[item.id] = Sound(url, speech.get(item.id))
    return found_of


def media_in(content: dict[str, Any]) -> Iterator[dict[str, Any]]:
    """Yield the video_url and image_url objects in the messages and responses of a chat."""
    said = [*(content.get("messages") or []), *(content.get("responses") or [])]
    said += [m for r in content.get("responses") or [] for m in r.get("messages") or []]
    for message in said:
        for part in message["content"] if isinstance(message.get("content"), list) else []:
            media = part.get(part.get("type") or "")
            if part.get("type") in ("video_url", "image_url") and isinstance(media, dict):
                yield media


async def with_links(item: Item, connection: StorageConnection | None) -> dict[str, Any] | None:
    """Return the content of an item with links that a browser can open for its videos."""
    if not item.content or item.modality != Modality.CHAT:
        return item.content
    content = copy.deepcopy(item.content)
    for media in media_in(content):
        uri = str(media.get("url") or "")
        if uri.startswith(UPLOADS) and not is_upload_of(item.org_id, uri):
            continue
        # A bucket that is not connected any more is like a file that is gone: the editor says so.
        with contextlib.suppress(LookupError):
            media["url"] = uri if uri.startswith("data:") else await item_link(uri, connection)
    return content


async def item_out(item: Item, sound: Sound | None = None) -> ItemOut:
    """Return an item as lists show it."""
    return ItemOut(
        id=item.id,
        dataset_id=item.dataset_id,
        key=item.key,
        modality=Modality(item.modality),
        media_type=item.media_type,
        thumb_url=await thumb_url(item),
        preview=preview_of(item.content),
        reply=reply_of(item.content),
        sound_url=sound.url if sound else None,
        speech=sound.speech if sound else None,
        width=item.width,
        height=item.height,
        duration_ms=item.duration_ms,
        frame_count=item.frame_count,
        page_count=item.page_count,
        size_bytes=item.size_bytes,
        metadata=item.meta,
        signals=item.signals,
        tags=item.tags,
        state=ItemState(item.state),
        error=item.error,
        notes=item.notes,
        created_at=item.created_at,
    )


# --- Adding ------------------------------------------------------------------------------


def storable(value: Any) -> Any:
    """Return a value as Postgres can store it in jsonb.

    Files and models produce NUL characters, halves of surrogate pairs, NaN and dates, and one of
    them would otherwise fail every row it is stored with.
    """
    if isinstance(value, str):
        if "\x00" in value:
            value = value.replace("\x00", "\N{REPLACEMENT CHARACTER}")
        try:
            value.encode()
        except UnicodeEncodeError:
            value = value.encode("utf-16", "surrogatepass").decode("utf-16", "replace")
        return value
    if value is None or isinstance(value, bool | int):
        return value
    if isinstance(value, float | Decimal):
        return float(value) if math.isfinite(value) else None
    if isinstance(value, dict):
        return {storable(str(k)): storable(v) for k, v in value.items()}
    if isinstance(value, list | tuple | set):
        return [storable(v) for v in value]
    return value.isoformat() if isinstance(value, date | datetime | time) else storable(str(value))


def media_type_of(name: str) -> str | None:
    """Guess the media type of a file from its name."""
    path = name.partition("?")[0].lower()
    suffix = ".nii" if path.endswith(".nii.gz") else PurePosixPath(path).suffix
    return _MEDIA_TYPES.get(suffix) or mimetypes.types_map.get(suffix)


def modality_of(media_type: str | None) -> Modality | None:
    """Return what kind of item a file is, or None for files nobody can label."""
    if not media_type:
        return None
    if media_type in _POINTCLOUDS:
        return Modality.POINTCLOUD
    if media_type in _SERIES:
        return Modality.SERIES
    if media_type in _VOLUMES:
        return Modality.VOLUME
    if media_type == "application/pdf":
        return Modality.DOCUMENT
    if media_type in WRITTEN:
        return Modality.TEXT
    kind = media_type.partition("/")[0]
    return Modality(kind) if kind in ("image", "video", "audio", "text") else None


def clean_tags(tags: Iterable[str]) -> list[str]:
    """Return tags as they are stored: trimmed, sorted and each only once.

    Raises:
        ValueError: If a tag is too long.
    """
    cleaned = sorted({storable(t).strip() for t in tags} - {""})
    if any(len(t) > _MAX_TAG_LENGTH for t in cleaned):
        raise ValueError(f"tags may have at most {_MAX_TAG_LENGTH} characters")
    return cleaned


def _own_upload(org_id: uuid.UUID, uri: str) -> None:
    if not is_upload_of(org_id, uri):
        raise ValueError("this upload does not belong to your organization")


def _check_address(org_id: uuid.UUID, uri: str, connection: StorageConnection | None) -> None:
    if uri.startswith(UPLOADS):
        _own_upload(org_id, uri)
    try:
        locate(uri, connection)
    except LookupError as exc:
        raise ValueError(str(exc)) from exc


def _check_beside(
    row: ItemIn, modality: Modality, org_id: uuid.UUID, connection: StorageConnection | None
) -> None:
    """Raise ValueError for what no editor could show along with an item."""
    names = Counter(other.name for other in row.beside)
    if names and names.most_common(1)[0][1] > 1:
        raise ValueError("two things beside it have the same name")
    for other in row.beside:
        if other.uri and modality == Modality.SERIES:
            _check_address(org_id, other.uri, connection)
        elif not (other.key and modality == Modality.VOLUME):
            raise ValueError(
                f"this is of the kind “{modality.value}”. Only a recording over time (series) can "
                "have videos beside it (uri), and only a medical image (volume) other ones (key)"
            )


def _prepare(
    key: str, row: ItemIn, org_id: uuid.UUID, connection: StorageConnection | None
) -> dict[str, Any]:
    """Return the columns of a new item.

    Raises:
        ValueError: If the row cannot become an item, with a message for whoever sent it.
    """
    if len(key.encode()) > _MAX_KEY_BYTES:
        raise ValueError(f"the key is too long. It may take {_MAX_KEY_BYTES:,} bytes")
    content = storable(row.content)
    values: dict[str, Any] = {
        "id": str(new_id()),
        "key": key,
        "uri": storable(row.uri),
        "content": content,
        "metadata": storable(row.metadata),
        "tags": clean_tags(row.tags),
        "signals": {},
        "beside": storable([b.model_dump(exclude_none=True) for b in row.beside]) or None,
    }
    if content is not None:
        if isinstance(content.get("text"), str):
            modality, media_type = Modality.TEXT, "text/plain"
        else:
            try:
                ChatContent.model_validate(content)
            except ValidationError as exc:
                first = exc.errors()[0]
                where = ".".join(map(str, first["loc"]))
                message = first["msg"].removeprefix("Value error, ")
                raise ValueError(f"{where}: {message}" if where else message) from exc
            for media in media_in(content):
                if (uri := str(media.get("url") or "")).startswith(UPLOADS):
                    _own_upload(org_id, uri)
            modality, media_type = Modality.CHAT, "application/json"
        if row.modality not in (None, modality):
            raise ValueError(f"this content is a {modality.value}, not a {row.modality.value}")
        _check_beside(row, modality, org_id, connection)
        about = {"media_type": media_type, "signals": signals_in(content)}
        return values | about | {"modality": modality, "state": ItemState.READY}

    assert row.uri is not None
    _check_address(org_id, row.uri, connection)
    media_type = storable(row.media_type) or media_type_of(row.uri) or media_type_of(key)
    modality = row.modality or modality_of(media_type)
    if modality is None:
        raise ValueError(f"cannot tell what kind of file {key!r} is. Set modality")
    if modality == Modality.CHAT:
        raise ValueError("chats are added with content, not as files")
    _check_beside(row, modality, org_id, connection)
    return values | {
        "modality": modality,
        "media_type": media_type or "application/octet-stream",
        "state": ItemState.PROCESSING,
    }


def process(
    db: AsyncSession,
    dataset: Dataset,
    item_ids: Sequence[uuid.UUID],
    priority: int = _PROCESS_PRIORITY,
) -> None:
    """Have the files of items in the state processing measured. The caller commits."""
    for start in range(0, len(item_ids), _PROCESS_TOGETHER):
        chunk = {"item_ids": [str(i) for i in item_ids[start : start + _PROCESS_TOGETHER]]}
        enqueue(db, "items.process", chunk, org_id=dataset.org_id, priority=priority)


async def map_soon(db: AsyncSession, dataset: Dataset) -> None:
    """Have the maps of a small dataset made again, once no more items come. The caller commits."""
    await db.flush()  # or the refresh takes back the new count
    # Whoever adds items at the same time waits here, and then finds the job.
    await db.refresh(dataset, ["item_count"], with_for_update={"key_share": True})
    if not 0 < dataset.item_count <= MAP_BY_ITSELF:
        return
    now, payload = datetime.now(UTC), {"dataset_id": str(dataset.id)}
    job = await db.scalar(
        select(Job).where(
            Job.org_id == dataset.org_id,
            Job.kind == MAP,
            Job.state == JobState.QUEUED,
            Job.payload == payload,
        )
    )
    if job is None:
        job = enqueue(db, MAP, payload, org_id=dataset.org_id, priority=MAP_LATER)
        job.run_at, job.message = now + _MAP_AFTER, "Starts when no more items arrive"
    elif job.created_by is None:
        job.run_at = min(now + _MAP_AFTER, job.created_at + _MAP_AT_MOST_AFTER)


async def add_items(
    db: AsyncSession,
    dataset: Dataset,
    rows: Sequence[ItemIn],
    *,
    priority: int = _PROCESS_PRIORITY,
) -> ItemsAdded:
    """Add items, or update those whose key exists, in one statement. The caller commits.

    Files are measured by the "items.process" job, which this enqueues with that priority.
    """
    connection = await connection_of(db, dataset)
    ready: dict[str, dict[str, Any]] = {}
    errors: list[RowError] = []
    rows_of: dict[str, int] = {}
    for n, row in enumerate(rows):
        key = storable(row.key)
        try:
            if key in ready:
                raise ValueError("this key appears twice")
            ready[key] = _prepare(key, row, dataset.org_id, connection)
            rows_of[key] = n
        except ValueError as exc:
            errors.append(RowError(row=n, key=key, message=str(exc)))
    for key in await _graded_otherwise(db, dataset.id, ready):
        del ready[key]
        errors.append(RowError(row=rows_of[key], key=key, message=_GRADED))
    if not ready:
        return ItemsAdded(created=0, updated=0, errors=errors)

    # Rows that say the same as before are measured only once: state changes with the file, and with
    # the videos beside a recording. The scans beside a scan are items, which measure themselves.
    result = await db.execute(
        text("""
            WITH new AS (
                SELECT * FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS row (
                    id uuid, key text, uri text, content jsonb, metadata jsonb, tags text[],
                    modality text, media_type text, state text, signals jsonb, beside jsonb
                )
            ), before AS (
                SELECT key, uri, modality, content, beside FROM items
                WHERE dataset_id = :dataset_id AND key IN (SELECT key FROM new)
            ), added AS (
                INSERT INTO items AS old (
                    org_id, dataset_id,
                    id, key, uri, content, metadata, tags, modality, media_type, state, signals,
                    beside
                )
                SELECT :org_id, :dataset_id, new.* FROM new
                ON CONFLICT (dataset_id, key) DO UPDATE SET
                    uri = excluded.uri, content = excluded.content,
                    metadata = old.metadata || excluded.metadata,
                    tags = ARRAY(SELECT DISTINCT unnest(old.tags || excluded.tags) ORDER BY 1),
                    modality = excluded.modality, media_type = excluded.media_type,
                    signals = CASE WHEN excluded.content IS NULL
                        THEN old.signals ELSE excluded.signals END,
                    state = CASE WHEN old.uri IS NOT DISTINCT FROM excluded.uri
                            AND (old.beside IS NOT DISTINCT FROM excluded.beside
                                OR old.modality = 'volume')
                        THEN old.state ELSE excluded.state END,
                    beside = excluded.beside,
                    kept_with = CASE WHEN old.uri IS NOT DISTINCT FROM excluded.uri
                        THEN old.kept_with END,
                    file_text = CASE WHEN old.uri IS NOT DISTINCT FROM excluded.uri
                        THEN old.file_text END,
                    updated_at = now()
                RETURNING id, key, uri, modality, state, content, beside, (xmax = 0) AS is_new
            )
            SELECT added.id, added.uri, added.modality, added.state, added.is_new, added.beside,
                before.uri AS old_uri, before.modality AS old_modality,
                before.beside AS old_beside,
                (added.uri, added.content) IS DISTINCT FROM (before.uri, before.content) AS differs
            FROM added LEFT JOIN before USING (key)
        """),
        {
            "org_id": dataset.org_id,
            "dataset_id": dataset.id,
            "rows": json.dumps(list(ready.values()), ensure_ascii=False),
        },
    )
    added = result.all()
    new_ids = [row.id for row in added if row.is_new]
    change = Counter(row.modality for row in added if row.is_new)
    for row in added:
        if row.old_modality and row.old_modality != row.modality:
            change.update({row.modality: 1, row.old_modality: -1})
    if change:
        await count_items_in(db, dataset, change)
    gone = [r.old_uri for r in added if r.old_uri != r.uri]
    gone += [b.get("uri") for r in added if r.old_beside != r.beside for b in r.old_beside or ()]
    await delete_unused_uploads(db, dataset.org_id, gone)
    if replaced := [row.id for row in added if row.differs and not row.is_new]:
        # What the model saw is gone. Without its vector, the item is read again.
        await db.execute(delete(ItemEmbedding).where(ItemEmbedding.item_id.in_(replaced)))
    unread = [row.id for row in added if row.state == ItemState.PROCESSING]
    process(db, dataset, unread, priority)
    if any(row.differs and row.state == ItemState.READY for row in added):
        await map_soon(db, dataset)
    return ItemsAdded(
        created=len(new_ids),
        updated=len(added) - len(new_ids),
        errors=errors,
        first_id=min(new_ids, default=None),
    )


_GRADED = (
    "people have graded this item by its criteria, so these stay as they are. To grade by other "
    "ones, add it with another key"
)


async def _graded_otherwise(
    db: AsyncSession, dataset_id: uuid.UUID, ready: Mapping[str, dict[str, Any]]
) -> list[str]:
    """Return the keys of items that were graded by other criteria than they would have now."""
    rubrics = {key: (row["content"] or {}).get("rubric") for key, row in ready.items()}
    found = await db.scalars(
        text("""
            SELECT items.key FROM items
            JOIN jsonb_each(CAST(:rubrics AS jsonb)) AS new ON new.key = items.key
            WHERE items.dataset_id = :dataset_id AND jsonb_exists(items.content, 'rubric')
                AND items.content -> 'rubric' <> new.value
                AND EXISTS (
                    SELECT FROM tasks JOIN assignments ON assignments.task_id = tasks.id
                    JOIN annotations ON annotations.assignment_id = assignments.id
                    WHERE tasks.item_id = items.id AND assignments.user_id IS NOT NULL
                        AND annotations.data ->> 'target' LIKE '%criteria/%'
                )
        """),
        {"dataset_id": dataset_id, "rubrics": json.dumps(rubrics, ensure_ascii=False)},
    )
    return list(found)


async def count_items_in(db: AsyncSession, dataset: Dataset, change: Counter[str]) -> None:
    """Change how many items of each modality a dataset says it has. The caller commits."""
    # Not a plain FOR UPDATE: that waits for everybody else who is adding items, and they for us.
    counts = ["item_count", "modalities"]
    await db.refresh(dataset, counts, with_for_update={"key_share": True})
    new = Counter(dataset.modalities)
    new.update(change)
    dataset.modalities = {modality: n for modality, n in sorted(new.items()) if n > 0}
    dataset.item_count = sum(dataset.modalities.values())


def datasets_of(project_id: uuid.UUID) -> Select[tuple[uuid.UUID]]:
    """Return a query for the datasets that a project has items of."""
    here = ProjectDataset.project_id == project_id
    return select(ProjectDataset.dataset_id).where(here, ProjectDataset.task_count > 0)


async def count_tasks_in(
    db: AsyncSession, project_id: uuid.UUID, dataset_id: uuid.UUID, change: int
) -> None:
    """Keep how many items of a dataset a project has. The caller commits."""
    row = pg_insert(ProjectDataset).values(
        project_id=project_id, dataset_id=dataset_id, task_count=max(change, 0)
    )
    now = func.greatest(ProjectDataset.task_count + change, 0)
    key = [ProjectDataset.project_id, ProjectDataset.dataset_id]
    await db.execute(row.on_conflict_do_update(index_elements=key, set_={"task_count": now}))


# --- Deleting ----------------------------------------------------------------------------


async def used_uploads(db: AsyncSession, org_id: uuid.UUID, uris: Iterable[str]) -> set[str]:
    """Return those of some uploaded files that an item is, or shows in its chat or beside it."""
    uris = list(uris)
    used = set(await db.scalars(select(Item.uri).where(Item.uri.in_(uris), IS_UPLOAD)))
    inside = select(func.jsonb_array_elements_text(_UPLOADS_INSIDE).label("uri"))
    inside = inside.where(
        Item.org_id == org_id, or_(Item.modality == Modality.CHAT, Item.beside.is_not(None))
    )
    found = inside.subquery()
    return used | set(await db.scalars(select(found.c.uri).where(found.c.uri.in_(uris)).distinct()))


async def delete_unused_uploads(
    db: AsyncSession, org_id: uuid.UUID, uris: Iterable[str | None]
) -> None:
    """Have uploaded files deleted that no item uses any more. The caller commits."""
    uploads = {uri for uri in uris if uri and uri.startswith(UPLOADS)}
    if not uploads:
        return
    if unused := uploads - await used_uploads(db, org_id, uploads):
        keys = sorted(uri.removeprefix(UPLOADS) for uri in unused)
        enqueue(db, "files.delete", {"keys": keys})


async def delete_items(db: AsyncSession, dataset: Dataset, ids: Collection[uuid.UUID]) -> None:
    """Delete items with their tasks and labels, and have their files deleted once that commits.

    Files in connected buckets are not touched. The caller commits.
    """
    in_batches = (
        select(Task.batch_id, func.count().label("n"))
        .where(Task.item_id.in_(ids), Task.batch_id.is_not(None))
        .group_by(Task.batch_id)
        .subquery()
    )
    await db.execute(
        update(Batch)
        .where(Batch.id == in_batches.c.batch_id)
        .values(task_count=func.greatest(Batch.task_count - in_batches.c.n, 0))
    )
    in_projects = select(Task.project_id, func.count()).where(Task.item_id.in_(ids))
    in_projects = in_projects.group_by(Task.project_id).order_by(Task.project_id)
    for project_id, n in (await db.execute(in_projects)).all():
        await count_tasks_in(db, project_id, dataset.id, -n)
    deleted = await db.execute(
        delete(Item)
        .where(Item.dataset_id == dataset.id, Item.id.in_(ids))
        .returning(
            *(Item.modality, Item.uri, _UPLOADS_INSIDE.label("inside")),
            *(Item.thumb_key, Item.view_key, Item.levels_key),
            *(Item.peaks_key, Item.words_key, Item.origin_key),
            Item.videos,
        )
    )
    rows = deleted.all()
    if not rows:
        return
    await count_items_in(
        db, dataset, Counter({m: -n for m, n in Counter(r[0] for r in rows).items()})
    )
    inside = [uri for row in rows for uri in row.inside or ()]
    await delete_unused_uploads(db, dataset.org_id, [*(row.uri for row in rows), *inside])
    made = [key for row in rows for key in row[3:-1] if key]
    made += [video["view_key"] for row in rows for video in row.videos or ()]
    if made:
        enqueue(db, "files.delete", {"keys": made})
