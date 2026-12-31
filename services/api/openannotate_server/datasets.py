"""Datasets: what is in them, changing many items at once, and uploading files.

Finding, adding and deleting items is in items.py.
"""

import random
import uuid
from collections import defaultdict
from collections.abc import Collection, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

import obstore
from pydantic import TypeAdapter, field_validator
from sqlalchemy import (
    ARRAY,
    ColumnElement,
    Select,
    Text,
    and_,
    bindparam,
    cast,
    func,
    select,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.auth import Caller
from openannotate_server.db import session
from openannotate_server.events import record
from openannotate_server.file_names import PURPOSES
from openannotate_server.items import (
    NUMBER,
    Look,
    Scalar,
    Selection,
    clean_tags,
    conditions,
    contains,
    delete_items,
    looks,
    selected,
    storable,
    used_uploads,
)
from openannotate_server.labels import Modality
from openannotate_server.models import (
    Dataset,
    Item,
    ItemState,
    Job,
    JobState,
    Project,
    Task,
    TaskState,
    new_id,
)
from openannotate_server.queue import Running, enqueue, handler
from openannotate_server.schemas import In
from openannotate_server.storage import UPLOADS, delete_files, link, own, upload_key

# --- Covers ------------------------------------------------------------------------------


async def covers(
    db: AsyncSession, dataset_ids: Collection[uuid.UUID]
) -> dict[uuid.UUID, list[Look]]:
    """Return what the first items of each dataset look like.

    They come from the 50 oldest items, which were processed first, so covers stay the same.
    """
    rows = await db.execute(
        text("""
            SELECT dataset.id, ARRAY(
                SELECT id FROM items WHERE dataset_id = dataset.id ORDER BY id LIMIT 50
            )
            FROM unnest(CAST(:ids AS uuid[])) AS dataset (id)
        """),
        {"ids": list(dataset_ids)},
    )
    return await looks(db, {dataset_id: ids for dataset_id, ids in rows})


# --- Changing many items -----------------------------------------------------------------

EditAction = Literal["add_tags", "remove_tags", "set_metadata", "delete"]
_PAST = {
    "add_tags": "tagged",
    "remove_tags": "untagged",
    "set_metadata": "described",
    "delete": "deleted",
}
# A request changes this many items itself, and a job this many in one transaction.
_AT_ONCE = 2000


class ItemChange(In):
    """What to change on one item. Metadata that is null is taken away."""

    id: uuid.UUID
    add_tags: list[str] = []
    remove_tags: list[str] = []
    metadata: dict[str, Any] = {}

    _tags = field_validator("add_tags", "remove_tags")(clean_tags)
    _metadata = field_validator("metadata")(storable)


@dataclass
class _Chosen:
    """A selection that means the same items again later.

    An edit changes what its filter matches, and items are added while a job runs. So the choice
    ends at the newest item there was, and a sample is every item whose hash is low enough.
    """

    dataset_id: uuid.UUID
    selection: Selection
    until: uuid.UUID
    seed: int = 0
    highest: int | None = None

    def where(self) -> list[ColumnElement[bool]]:
        """Return the choice as SQL conditions on Item."""
        if self.selection.filter is None:
            ids = self.selection.item_ids or []
            found = [Item.dataset_id == self.dataset_id, Item.id.in_(ids)]
        else:
            found = [*conditions(self.dataset_id, self.selection.filter), Item.id <= self.until]
        if self.highest is not None:
            found.append(self.hash() <= self.highest)
        return found

    def hash(self) -> ColumnElement[int]:
        """Return a number per item that looks random, and is the same every time."""
        return func.uuid_hash_extended(Item.id, self.seed)

    async def draw_sample(self, db: AsyncSession, size: int) -> None:
        """Keep this many of the chosen items, at random."""
        self.seed = random.getrandbits(62)
        self.highest = await db.scalar(
            select(self.hash()).where(*self.where()).order_by(self.hash()).offset(size - 1).limit(1)
        )


_chosen = TypeAdapter(_Chosen)


async def edit_items(
    db: AsyncSession,
    dataset: Dataset,
    selection: Selection,
    action: EditAction,
    tags: list[str],
    metadata: dict[str, Any],
    caller: Caller,
) -> tuple[int, Job | None, list[ItemChange]]:
    """Change or delete a selection, at once or in a job when it is large. The caller commits.

    Returns:
        How many items the selection holds, the job if there is one, and what takes the change
        back. A job says nothing about that, and what is deleted stays deleted.
    """
    chosen = _Chosen(dataset.id, selection, until=new_id())
    count = await db.scalar(select(func.count(Item.id)).where(*chosen.where())) or 0
    if selection.sample and selection.sample < count:
        await chosen.draw_sample(db, selection.sample)
        count = selection.sample
    if count == 0:
        return 0, None, []
    detail: dict[str, Any] = {"count": count}
    detail |= {"tags": tags} if tags else {"fields": sorted(metadata)} if metadata else {}
    did = f"items.{_PAST[action]}"
    record(db, dataset.org_id, caller, did, dataset, name=dataset.name, **detail)
    if count > _AT_ONCE:
        payload = {
            "chosen": _chosen.dump_python(chosen, mode="json"),
            "action": action,
            "tags": tags,
            "metadata": metadata,
            "count": count,
        }
        job = enqueue(db, "items.edit", payload, org_id=dataset.org_id, created_by=caller.user.id)
        return count, job, []
    ids = (await db.scalars(select(Item.id).where(*chosen.where()))).all()
    undo = [] if action == "delete" else await _way_back(db, ids, action, tags, metadata)
    await apply_edit(db, dataset, ids, action, tags, metadata)
    return count, None, undo


async def _way_back(
    db: AsyncSession,
    ids: Sequence[uuid.UUID],
    action: EditAction,
    tags: list[str],
    metadata: dict[str, Any],
) -> list[ItemChange]:
    """Return what makes the items as they are now, for those that an edit will change."""
    rows = await db.execute(
        select(Item.id, Item.tags, Item.meta)
        .where(Item.id.in_(ids))
        .order_by(Item.id)
        .with_for_update()
    )
    undo = []
    for item_id, had, meta in rows:
        change = ItemChange(id=item_id)
        if action == "add_tags":
            change.remove_tags = [t for t in tags if t not in had]
        elif action == "remove_tags":
            change.add_tags = [t for t in tags if t in had]
        else:
            now = {name: meta.get(name) for name in metadata}
            change.metadata = {} if now == metadata else now
        if change.remove_tags or change.add_tags or change.metadata:
            undo.append(change)
    return undo


async def change_items(
    db: AsyncSession, dataset: Dataset, changes: Sequence[ItemChange], caller: Caller
) -> None:
    """Change each of these items in its own way, and record it. The caller commits."""
    await change_each(db, dataset.id, changes)
    detail = {"name": dataset.name, "count": len(changes)}
    record(db, dataset.org_id, caller, "items.restored", dataset, **detail)


async def change_each(
    db: AsyncSession, dataset_id: uuid.UUID, changes: Sequence[ItemChange]
) -> None:
    """Change each of these items in its own way, in one statement. The caller commits."""
    await db.execute(
        text("""
            UPDATE items SET
                tags = ARRAY(
                    SELECT DISTINCT tag FROM unnest(items.tags || new.add_tags) AS tag
                    WHERE tag <> ALL(new.remove_tags) ORDER BY 1
                ),
                metadata = (items.metadata || new.metadata) - ARRAY(
                    SELECT key FROM jsonb_each(new.metadata) WHERE value = 'null'
                ),
                updated_at = now()
            FROM jsonb_to_recordset(:changes)
                AS new (id uuid, add_tags text[], remove_tags text[], metadata jsonb)
            WHERE items.id = new.id AND items.dataset_id = :dataset_id
        """).bindparams(bindparam("changes", type_=JSONB)),
        {"changes": [c.model_dump(mode="json") for c in changes], "dataset_id": dataset_id},
    )


async def apply_edit(
    db: AsyncSession,
    dataset: Dataset,
    ids: Sequence[uuid.UUID],
    action: str,
    tags: list[str],
    metadata: dict[str, Any] | None = None,
) -> None:
    """Change these items in one statement. Metadata that is set to null is taken away."""
    if action == "delete":
        await delete_items(db, dataset, ids)
        return
    if action == "set_metadata":
        await db.execute(
            text("""
                UPDATE items SET metadata = (metadata || :new) - CAST(:gone AS text[]),
                    updated_at = now()
                WHERE id = ANY(:ids)
            """).bindparams(bindparam("new", type_=JSONB)),
            {
                "ids": list(ids),
                "new": metadata,
                "gone": [k for k, v in (metadata or {}).items() if v is None],
            },
        )
        return
    if action == "add_tags":
        new, needed = "SELECT DISTINCT unnest(tags || :tags) ORDER BY 1", "NOT tags @> :tags"
    else:
        new, needed = "SELECT t FROM unnest(tags) AS t WHERE t <> ALL(:tags)", "tags && :tags"
    statement = f"""
        UPDATE items SET tags = ARRAY({new}), updated_at = now()
        WHERE id = ANY(:ids) AND {needed}
    """  # noqa: S608  # both parts are written above
    await db.execute(
        text(statement).bindparams(bindparam("tags", type_=ARRAY(Text))),
        {"ids": list(ids), "tags": tags},
    )


@handler("items.edit")
async def edit_many_items(job: Running) -> dict[str, Any]:
    """Change or delete a large selection, in the order of ids."""
    chosen = _chosen.validate_python(job.payload["chosen"])
    total, done, after = job.payload["count"], 0, None
    while True:
        async with session() as db:
            dataset = await db.get(Dataset, chosen.dataset_id)
            if dataset is None or dataset.deleted_at:
                break
            ids = select(Item.id).where(*chosen.where()).order_by(Item.id).limit(_AT_ONCE)
            found = (await db.scalars(ids.where(Item.id > after) if after else ids)).all()
            if not found:
                break
            change = (job.payload[k] for k in ("action", "tags", "metadata"))
            await apply_edit(db, dataset, found, *change)
            await db.commit()
        done, after = done + len(found), found[-1]
        await job.progress(done / max(total, done), f"{done:,} of {total:,} items")
    return {"items": done}


@dataclass
class Usage:
    """What a selection of items holds, and what is lost when they are deleted."""

    items: int
    kinds: dict[Modality, int]  # without those that could not be opened
    tasks: int
    worked_on: int
    labels: int
    projects: dict[uuid.UUID, int]  # how many of the items each has
    tags: list[tuple[str, int]]
    looks: list[Look]  # of the first items


async def usage_of(db: AsyncSession, dataset: Dataset, selection: Selection) -> Usage:
    """Count the tasks and final labels that belong to the selected items."""
    ids = _Chosen(dataset.id, selection, until=new_id()).where()
    usable = func.count().filter(Item.state != ItemState.FAILED)
    kinds = (
        await db.execute(
            select(Item.modality, func.count(), usable).where(*ids).group_by(Item.modality)
        )
    ).all()
    found = await db.execute(
        select(
            Task.project_id,
            func.count().label("tasks"),
            func.count().filter(Task.annotation_count > 0).label("worked_on"),
            # Counting what everybody made would read every label of a large dataset.
            func.coalesce(
                func.sum(Task.annotation_count).filter(Task.state == TaskState.DONE), 0
            ).label("labels"),
        )
        .join(Project, Project.id == Task.project_id)
        .where(Task.item_id.in_(select(Item.id).where(*ids)), Project.deleted_at.is_(None))
        .group_by(Task.project_id)
    )
    rows = found.all()
    first = (await db.scalars(select(Item.id).where(*ids).order_by(Item.id).limit(24))).all()
    tag = select(func.unnest(Item.tags).label("name")).where(*ids).subquery().c.name
    tags = select(tag, func.count()).group_by(tag).order_by(func.count().desc(), tag)
    return Usage(
        items=sum(n for _, n, _ in kinds),
        kinds={Modality(kind): n for kind, _, n in kinds if n},
        tasks=sum(r.tasks for r in rows),
        worked_on=sum(r.worked_on for r in rows),
        labels=sum(r.labels for r in rows),
        projects={r.project_id: r.tasks for r in rows},
        tags=[(name, n) for name, n in await db.execute(tags)],
        looks=(await looks(db, {dataset.id: first}))[dataset.id],
    )


@dataclass
class TagsOf:
    """The tags that tell some items apart. Those that all of them have are left out.

    Where there are none, the folders that the items are in, as in "cat/".
    """

    items: int
    tagged: int  # items with at least one of these tags
    tags: list[tuple[str, int]]  # the most frequent first
    together: list[tuple[str, str]]  # tags that an item has both of


# Folders that are no kind of thing. A date or a long number is a day or a batch.
_NO_CLASS = rf"^({PURPOSES}|[\d\W_]{{3,}})$"


async def tags_of(db: AsyncSession, dataset: Dataset, selection: Selection) -> TagsOf:
    """Say how the selected items are tagged, for a question that starts from their tags.

    People also sort files into a folder for each kind. Those count when nothing is tagged, and
    when they hold two items or more each: a folder for every patient is no kind.
    """
    chosen = selected(dataset.id, selection).with_only_columns(Item.id, Item.tags, Item.key)
    chosen = chosen.cte("chosen")
    count = await db.scalar(select(func.count()).select_from(chosen)) or 0
    tagged = select(chosen.c.id, func.unnest(chosen.c.tags).label("tag"))
    if (found := await _telling(db, tagged, count)).tags:
        return found
    folder = func.split_part(chosen.c.key, "/", -2)
    sorted_ = select(chosen.c.id, (folder + "/").label("tag"))
    is_kind = and_(folder != "", folder.op("!~*")(_NO_CLASS))
    folders = await _telling(db, sorted_.where(is_kind), count)
    return folders if 2 * len(folders.tags) <= folders.tagged else found


async def _telling(db: AsyncSession, tags: Select[tuple[uuid.UUID, str]], count: int) -> TagsOf:
    """Count the tags of some items, given as pairs, that not all of the items have."""
    each = tags.cte("each")
    frequent = select(each.c.tag).group_by(each.c.tag).having(func.count() < count).cte("frequent")
    telling = select(each).join(frequent, frequent.c.tag == each.c.tag).cte("telling")
    size = func.count().label("size")
    tags = select(telling.c.tag, size).group_by(telling.c.tag).order_by(size.desc(), telling.c.tag)
    one, other = telling.alias(), telling.alias()
    both = and_(one.c.id == other.c.id, one.c.tag < other.c.tag)
    return TagsOf(
        items=count,
        tagged=await db.scalar(select(func.count(telling.c.id.distinct()))) or 0,
        tags=[(tag, n) for tag, n in await db.execute(tags.limit(_MOST_TAGS))],
        together=[
            (a, b)
            for a, b in await db.execute(
                select(one.c.tag, other.c.tag).join(other, both).distinct().limit(_MOST_PAIRS)
            )
        ],
    )


# --- What can be filtered by -------------------------------------------------------------

_SAMPLE_ABOVE = 50_000
_SAMPLE_SIZE = 20_000
_BINS = 20
_MOST_VALUES = 50  # shown of one metadata field
_MOST_TAGS = 1000
_MOST_PAIRS = 5000


@dataclass
class Spread:
    """The lowest and highest value of a number, and how many items lie in each part between."""

    low: float
    high: float
    histogram: list[int] = field(default_factory=lambda: [0] * _BINS)


@dataclass
class Found:
    """The tags, metadata and signals in a dataset, with how many items have them.

    A metadata field is in numbers when it is measured, and in metadata otherwise: with its most
    common values, or with none when nearly every item has another one, as with ids.
    """

    tags: list[tuple[str, int]] = field(default_factory=list)
    metadata: dict[str, list[tuple[Scalar, int]]] = field(default_factory=dict)
    numbers: dict[str, Spread] = field(default_factory=dict)
    signals: dict[str, Spread] = field(default_factory=dict)


async def find_facets(db: AsyncSession, dataset: Dataset) -> Found:
    """Look at what the items of a dataset have in common.

    Tags are always complete. Metadata and signals come from a sample in large datasets, and
    their counts are estimates for all of it.
    """
    items = "SELECT id FROM items WHERE dataset_id = :owner_id"
    found = await _describe(db, items, dataset.id, dataset.item_count)
    found.tags = await _tags_in(db, "items WHERE dataset_id = :owner_id", dataset.id)
    return found


async def find_task_facets(db: AsyncSession, project: Project) -> Found:
    """Look at the tags, metadata and signals that the items of a project have in common."""
    count = await db.scalar(select(func.count()).where(Task.project_id == project.id)) or 0
    items = "SELECT item_id AS id FROM tasks WHERE project_id = :owner_id"
    found = await _describe(db, items, project.id, count)
    ours = "tasks JOIN items ON items.id = item_id WHERE project_id = :owner_id"
    found.tags = await _tags_in(db, ours, project.id)
    return found


async def _tags_in(db: AsyncSession, items: str, owner_id: uuid.UUID) -> list[tuple[str, int]]:
    """Return the tags of some items with how many have each, the most frequent first."""
    rows = await db.execute(
        text(f"""
            SELECT tag, count(*) FROM (SELECT tags FROM {items} AND tags <> '{{}}') AS found,
                unnest(tags) AS tag
            GROUP BY tag ORDER BY count(*) DESC, tag LIMIT 1000
        """),  # noqa: S608
        {"owner_id": owner_id},
    )
    return [(tag, n) for tag, n in rows]


async def _describe(db: AsyncSession, items: str, owner_id: uuid.UUID, count: int) -> Found:
    """Look at the metadata and signals of some items.

    Args:
        db: The session.
        items: A query for their ids. It may use :owner_id.
        owner_id: What the items belong to.
        count: How many there are.
    """
    found = Found()
    every = max(count // _SAMPLE_SIZE, 1) if count > _SAMPLE_ABOVE else 1
    rows = await db.execute(
        text(f"""
            WITH sample AS MATERIALIZED (
                SELECT metadata, signals FROM items WHERE id IN (
                    SELECT id FROM ({items}) AS item
                    WHERE :every = 1 OR uuid_hash_extended(id, 0) % :every = 0
                )
            ), field AS MATERIALIZED (
                SELECT key, value, count(*) AS n, value #>> '{{}}' ~ :number AS is_number
                FROM sample, jsonb_each(metadata)
                WHERE jsonb_typeof(value) IN ('string', 'number', 'boolean')
                    AND octet_length(value::text) <= 200
                GROUP BY key, value
            ), about AS (
                SELECT key, count(*) AS different, sum(n) AS items,
                    bool_and(is_number) AND count(*) > 10 AS is_measured
                FROM field GROUP BY key
            ), measured AS MATERIALIZED (
                SELECT 'signal' AS of, key, CAST(value AS float) AS value, 1 AS n
                FROM sample, jsonb_each(signals) WHERE jsonb_typeof(value) = 'number'
                UNION ALL
                SELECT 'number', key,
                    CASE WHEN is_number THEN CAST(value #>> '{{}}' AS float) END, n
                FROM field JOIN about USING (key) WHERE is_measured
            ), range AS (
                SELECT of, key, min(value) AS low, max(value) AS high FROM measured GROUP BY 1, 2
            )
            SELECT 'size' AS kind, NULL AS key, CAST(NULL AS jsonb) AS value, count(*) AS n
            FROM sample
            UNION ALL
            SELECT 'field', key, NULL, items FROM about WHERE NOT is_measured
            UNION ALL
            SELECT 'value', key, value, n FROM (
                SELECT key, value, n,
                    row_number() OVER (PARTITION BY key ORDER BY n DESC, value) AS place
                FROM field JOIN about USING (key)
                WHERE NOT is_measured AND (different <= :most OR items >= 1.1 * different)
            ) AS common WHERE place <= :most
            UNION ALL
            SELECT of, key, jsonb_build_array(low, high), 0 FROM range
            UNION ALL
            SELECT of || '-bin', key, to_jsonb(CASE WHEN low = high THEN 1
                ELSE least(width_bucket(value, low, high, :bins), :bins) END), sum(n)
            FROM measured JOIN range USING (of, key) GROUP BY 1, 2, 3
        """).bindparams(every=every, most=_MOST_VALUES, bins=_BINS, number=NUMBER),  # noqa: S608
        {"owner_id": owner_id},
    )
    by_kind: dict[str, list[Any]] = defaultdict(list)
    for row in rows:
        by_kind[row.kind].append(row)
    scale = count / max(by_kind["size"][0].n, 1) if every > 1 else 1
    found.metadata = {row.key: [] for row in sorted(by_kind["field"], key=lambda r: r.key)}
    for row in sorted(by_kind["value"], key=lambda r: (-r.n, str(r.value))):
        found.metadata[row.key].append((row.value, round(row.n * scale)))
    for kind, spreads in (("number", found.numbers), ("signal", found.signals)):
        for row in sorted(by_kind[kind], key=lambda r: r.key):
            spreads[row.key] = Spread(*row.value)
        for row in by_kind[f"{kind}-bin"]:
            spreads[row.key].histogram[row.value - 1] = round(row.n * scale)
    return found


# --- Uploading ---------------------------------------------------------------------------

# Long enough for a slow upload, and for the import of a file that was uploaded for it.
_KEEP_UPLOADS = timedelta(days=2)


async def known_files(
    db: AsyncSession, dataset: Dataset, names: Sequence[str]
) -> dict[str, int | None]:
    """Return the size of the items that have these keys. None while it is not measured yet.

    Those that could not be opened are left out, so that they are sent again.
    """
    query = select(Item.key, Item.size_bytes).where(
        Item.dataset_id == dataset.id, Item.key.in_(names), Item.state != ItemState.FAILED
    )
    return dict((await db.execute(query)).all())


async def prepare_uploads(
    db: AsyncSession, org_id: uuid.UUID, folder: str, names: Sequence[str]
) -> list[tuple[str, str]]:
    """Return a link to put each file at, and its uri. The caller commits.

    folder is the id of a dataset, or "uploads" for files that belong to none. A job later
    deletes the files that did not become items.
    """
    place = [org_id, folder, new_id().hex]
    keys = [upload_key(*place, filename=name) for name in names]
    clean_later(db, org_id, "/".join(map(str, place)))
    return [(await link(own(), key, method="PUT"), UPLOADS + key) for key in keys]


def clean_later(db: AsyncSession, org_id: uuid.UUID, folder: str) -> None:
    """Have the files of a folder deleted that are no items by then. The caller commits."""
    # The job belongs to nobody, so that lists of jobs do not show it waiting.
    payload = {"org_id": str(org_id), "folder": folder}
    enqueue(db, "uploads.clean", payload).run_at = datetime.now(UTC) + _KEEP_UPLOADS


@handler("uploads.clean")
async def clean_uploads(job: Running) -> dict[str, Any]:
    """Delete the files of one upload request that no item uses."""
    folder = job.payload["folder"]
    files = await obstore.list(own().store, prefix=f"{folder}/").collect_async()
    uris = {UPLOADS + f["path"] for f in files}
    async with session() as db:
        unused = uris - await used_uploads(db, uuid.UUID(job.payload["org_id"]), uris)
        reading = await db.scalar(
            select(func.count(Job.id)).where(
                Job.org_id == uuid.UUID(job.payload["org_id"]),
                Job.state.in_([JobState.QUEUED, JobState.RUNNING]),
                contains(cast(Job.payload, Text), folder),
            )
        )
        if unused and reading:  # an import still needs the file it was given
            enqueue(db, job.kind, job.payload).run_at = datetime.now(UTC) + _KEEP_UPLOADS
            await db.commit()
            return {"deleted": 0}
    await delete_files(sorted(uri.removeprefix(UPLOADS) for uri in unused))
    return {"deleted": len(unused)}
