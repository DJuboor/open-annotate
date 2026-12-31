"""Maps of datasets: every item is a point, and similar items are close together.

arrange.py computes where the points go. This module brings it the vectors that search.py keeps,
stores what comes back, and answers what the page asks about the points: which ones match a filter
or resemble something, and what the items at some of them are. layers.py says how to color them.

Points have numbers: n is the position of a point in the packed numbers of its map. Sets of points
travel as bits, see items.Points. A map never changes. A new one is made next to it and starts from
its places, and the old one stays for the people who are looking at it.
"""

import asyncio
import base64
import threading
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Collection, Sequence
from dataclasses import asdict, dataclass
from datetime import datetime
from itertools import batched
from typing import Any

import numpy as np
from numpy.typing import NDArray
from pgvector.sqlalchemy import HALFVEC
from pydantic import Field
from sqlalchemy import (
    REAL,
    ColumnElement,
    Text,
    and_,
    case,
    cast,
    delete,
    exists,
    func,
    literal,
    select,
    text,
)
from sqlalchemy.dialects.postgresql import distinct_on
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import items, naming, search
from openannotate_server.arrange import Arrangement, Axes, arrange, places_of
from openannotate_server.cards import MapItem, card_of, map_items
from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.items import sound_urls
from openannotate_server.labels import Modality
from openannotate_server.models import (
    Assignment,
    AssignmentState,
    Dataset,
    DatasetMap,
    Item,
    ItemEmbedding,
    Job,
    JobState,
    MapPoint,
    Project,
    ProjectDataset,
    Stage,
    Task,
    TaskState,
    new_id,
)
from openannotate_server.protocol import EMBEDDING_SIZE
from openannotate_server.queue import Cancelled, Permanent, Running, enqueue, handler
from openannotate_server.schemas import JobOut, Out

_KEPT = 2  # the newest map, and the one that people may still be looking at
_SAMPLE = 50_000  # vectors that say in which directions all of them differ
_READ_FOR_NAMES = 300  # items of each region


# --- Making a map ------------------------------------------------------------------------


async def renew(db: AsyncSession, dataset: Dataset, user_id: uuid.UUID) -> Job:
    """Have a map made now, unless that is happening already. The caller commits."""
    job = (await _jobs(db, dataset.org_id, [dataset.id])).get(dataset.id)
    if job and job.state == JobState.RUNNING:
        return job
    if job and job.state == JobState.QUEUED:
        # It was waiting for more items to come, and for everything that somebody asked for.
        job.run_at, job.created_by = func.now(), job.created_by or user_id
        job.priority, job.message = 0, None
        return job
    payload = {"dataset_id": str(dataset.id)}
    return enqueue(db, items.MAP, payload, org_id=dataset.org_id, created_by=user_id)


async def _jobs(
    db: AsyncSession, org_id: uuid.UUID, dataset_ids: Collection[uuid.UUID]
) -> dict[uuid.UUID, Job]:
    """Return the job that is making a map of each dataset, or else its last one."""
    about = Job.payload["dataset_id"].astext
    is_open = Job.state.in_([JobState.RUNNING, JobState.QUEUED])
    jobs = await db.scalars(
        select(Job)
        .where(Job.org_id == org_id, Job.kind == items.MAP, about.in_(map(str, dataset_ids)))
        .order_by(about, is_open.desc(), (Job.state == JobState.RUNNING).desc(), Job.id.desc())
        .ext(distinct_on(about))
        .execution_options(populate_existing=True)
    )
    return {uuid.UUID(job.payload["dataset_id"]): job for job in jobs}


@dataclass
class _Reading(Running):
    """The first half of the job, in which a model reads the items. See search.index_items."""

    things: str = "items"

    async def progress(self, fraction: float, message: str | None = None) -> None:
        """Say what is read, instead of which items."""
        words = message.replace("items", self.things) + " read" if message else None
        await super().progress(fraction / 2, words)


_THINGS = {("image",): "pictures", ("text",): "texts", ("chat",): "chats"}


@handler(items.MAP, is_long=True)
async def make_map(job: Running) -> dict[str, Any]:
    """Read the items that are new, arrange all of them, and store the map."""
    dataset_id = uuid.UUID(job.payload["dataset_id"])
    by_itself = job.created_by is None
    async with session() as db:
        dataset = await db.get(Dataset, dataset_id)
        if dataset is None or dataset.deleted_at:
            raise Permanent("The dataset was deleted")
        if by_itself:
            try:
                await search.find_embedder(db, dataset.org_id)
            except Problem:
                return {}  # nobody asked for a map, so nobody has to know what is missing
    things = _THINGS.get(tuple(dataset.modalities), "items")
    await search.index_items(_Reading(**vars(job), things=things))

    async with session() as db:
        old = await newest(db, dataset_id)
        old_ids = await _ids_of(db, old) if old else np.zeros(0, "S16")
        old_places = None
        if old:
            packed = await db.scalar(select(DatasetMap.places).where(DatasetMap.id == old.id))
            old_places = places_of(np.frombuffer(packed, "<u2").reshape(-1, 2), old.aspect)
    model, ids, vectors = await _read(dataset_id)
    if model is None:
        if by_itself:
            return {}
        raise Permanent("None of the items could be read, so there is nothing to put on a map")
    if by_itself and old and old.model == model and np.array_equal(ids, old_ids):
        return {"map_id": str(old.id), "points": old.count}
    start = None
    if old_places is not None:
        start = np.full(len(ids), np.nan, np.complex64)
        _, now, before = np.intersect1d(ids, old_ids, assume_unique=True, return_indices=True)
        start[now] = old_places[before]
    found = await _arrange(job, vectors, start, f"Arranging {len(ids):,} {things}")
    await job.progress(0.96, "Naming what is alike")
    names = await _names(dataset, model, ids, found)
    map_id = await _store(dataset, model, ids, found, names)
    return {"map_id": str(map_id), "points": len(ids)}


async def _arrange(
    job: Running, vectors: NDArray[np.float32], start: NDArray[np.complex64] | None, message: str
) -> Arrangement:
    """Compute a map in a thread, and stop it when the job is cancelled or this process ends."""
    loop, stopped, told = asyncio.get_running_loop(), threading.Event(), time.monotonic()

    def report(share: float) -> None:
        nonlocal told
        if stopped.is_set():
            raise Cancelled
        if time.monotonic() - told > 1:
            told = time.monotonic()
            progress = job.progress(0.55 + 0.4 * share, message)
            asyncio.run_coroutine_threadsafe(progress, loop).result()

    await job.progress(0.55, message)
    try:
        return await asyncio.to_thread(arrange, vectors, start, report)
    except asyncio.CancelledError:
        stopped.set()
        raise


# How Postgres sends a row with an id and a halfvec in a binary COPY.
_ROW = np.dtype(
    [
        ("fields", ">i2"),
        ("id_size", ">i4"),
        ("id", "S16"),
        ("size", ">i4"),
        ("numbers", ">i2"),
        ("unused", ">i2"),
        ("vector", ">f2", EMBEDDING_SIZE),
    ]
)
_HEADER = 19  # bytes before the first row
_POINT = np.dtype(
    [
        ("fields", ">i2"),
        ("map_size", ">i4"),
        ("map_id", "S16"),
        ("n_size", ">i4"),
        ("n", ">i4"),
        ("item_size", ">i4"),
        ("item_id", "S16"),
    ]
)
_TOGETHER = 4000  # rows that are taken apart at once


async def _copy(
    db: AsyncSession, query: str, *args: Any, take: Callable[[NDArray[Any]], Awaitable[None]]
) -> None:
    """Hand over ids and vectors as Postgres sends them, some thousand rows at a time."""
    waiting, skip = bytearray(), _HEADER

    async def collect(part: bytes, *, is_last: bool = False) -> None:
        nonlocal skip
        waiting.extend(part)
        whole = (len(waiting) - skip) // _ROW.itemsize  # what follows the last row is shorter
        if whole >= _TOGETHER or (is_last and whole > 0):
            end = skip + whole * _ROW.itemsize
            await take(np.frombuffer(bytes(waiting[skip:end]), _ROW))
            del waiting[:end]
            skip = 0

    raw = await (await db.connection()).get_raw_connection()
    await raw.driver_connection.copy_from_query(query, *args, output=collect, format="binary")
    await collect(b"", is_last=True)


def _unit(rows: NDArray[Any]) -> NDArray[np.float32]:
    """Return the vectors in some rows, each of length one, as the search compares them."""
    vectors = rows["vector"].astype(np.float32)
    return vectors / np.maximum(np.linalg.norm(vectors, axis=1, keepdims=True), 1e-9)


async def _read(
    dataset_id: uuid.UUID,
) -> tuple[str | None, NDArray[np.bytes_], NDArray[np.float32]]:
    """Return the model that made most vectors of a dataset, the items it read, and the vectors.

    The vectors are reduced as they arrive, so that a million of them fit in memory. The items are
    in the order of their ids.
    """
    async with session() as db:
        count = func.count()
        most = await db.execute(
            select(ItemEmbedding.model, count)
            .where(ItemEmbedding.dataset_id == dataset_id)
            .group_by(ItemEmbedding.model)
            .order_by(count.desc(), ItemEmbedding.model)
            .limit(1)
        )
        model, total = most.one_or_none() or (None, 0)
        ids, vectors = np.empty(total, "S16"), np.empty((total, 0), np.float32)
        if model is None:
            return None, ids, vectors
        # Drawn by their hash and in order, so that the same items always give the same map.
        some = """
            SELECT item_id, embedding FROM item_embeddings
            WHERE dataset_id = $1 AND model = $2
                AND ($3 = 1 OR uuid_hash_extended(item_id, 1) % $3 = 0)
        """
        every = total // _SAMPLE + 1
        drawn: list[NDArray[np.float32]] = []

        async def draw(rows: NDArray[Any]) -> None:
            drawn.append(_unit(rows))

        await _copy(db, some + "ORDER BY item_id", dataset_id, model, every, take=draw)
        axes = await asyncio.to_thread(Axes.of, np.concatenate(drawn))
        drawn.clear()
        vectors = np.empty((total, axes.directions.shape[1]), np.float32)
        done = 0

        async def reduce(rows: NDArray[Any]) -> None:
            nonlocal done
            rows = rows[: total - done]  # some may have been added since they were counted
            here = slice(done, done + len(rows))
            ids[here] = rows["id"]
            vectors[here] = await asyncio.to_thread(lambda: axes.reduce(_unit(rows)))
            done += len(rows)

        await _copy(db, some, dataset_id, model, 1, take=reduce)
    order = np.argsort(ids[:done], kind="stable")
    return model, ids[order], vectors[order]


async def _ids_of(db: AsyncSession, made: DatasetMap) -> NDArray[np.bytes_]:
    """Return the items of a map as bytes, in the order of its points."""
    packed = await db.scalar(
        text("""
            SELECT string_agg(uuid_send(item_id), '' ORDER BY n) FROM map_points WHERE map_id = :id
        """),
        {"id": made.id},
    )
    return np.frombuffer(packed or b"", "S16")


def uuids(ids: NDArray[np.bytes_]) -> list[uuid.UUID]:
    """Return ids as other modules use them. On its own, numpy cuts zeros off the end of one."""
    packed = ids.tobytes()
    return [uuid.UUID(bytes=packed[n : n + 16]) for n in range(0, len(packed), 16)]


async def vectors_of(
    db: AsyncSession, item_ids: Sequence[uuid.UUID], model: str
) -> tuple[NDArray[np.float32], NDArray[np.bool_]]:
    """Return the vectors that a model made of items, and which items have one."""
    row_of = {item_id: i for i, item_id in enumerate(item_ids)}
    vectors = np.zeros((len(item_ids), EMBEDDING_SIZE), np.float32)
    is_there = np.zeros(len(item_ids), bool)

    async def take(rows: NDArray[Any]) -> None:
        places = [row_of[i] for i in uuids(rows["id"])]
        vectors[places], is_there[places] = _unit(rows), True

    wanted = """
        SELECT item_id, embedding FROM item_embeddings
        WHERE item_id = ANY($1::uuid[]) AND model = $2
    """
    await _copy(db, wanted, list(item_ids), model, take=take)
    return vectors, is_there


async def _names(
    dataset: Dataset, model: str, ids: NDArray[np.bytes_], found: Arrangement
) -> list[str | None]:
    """Say in a word or two what each region is about, going by some of its items."""
    regions = range(len(found.regions))
    members = [np.flatnonzero(found.region_of == region) for region in regions]
    some = np.concatenate(
        [np.zeros(0, int), *(m[:: len(m) // _READ_FOR_NAMES + 1] for m in members)]
    )
    row_of = {item_id: i for i, item_id in enumerate(uuids(ids[some]))}
    region_of = found.region_of[some].astype(int)
    texts: list[str | None] = [None] * len(some)
    async with session() as db:
        vectors, _ = await vectors_of(db, list(row_of), model)
        for part in batched(row_of, 1000):
            written = select(Item).where(Item.id.in_(part), Item.content.is_not(None))
            for item in await db.scalars(written):
                texts[row_of[item.id]] = search.words_of(item)
            db.expunge_all()
            # The list of things to name pictures after says nothing about points and curves.
            unseen = Item.modality.in_([Modality.POINTCLOUD, Modality.AUDIO, Modality.SERIES])
            others = select(Item.id).where(Item.id.in_(part), Item.content.is_(None), unseen)
            region_of[[row_of[item_id] for item_id in await db.scalars(others)]] = -1
        return await naming.names_for(
            db, dataset.org_id, model, vectors, region_of, len(found.regions), texts
        )


async def _store(
    dataset: Dataset,
    model: str,
    ids: NDArray[np.bytes_],
    found: Arrangement,
    names: Sequence[str | None],
) -> uuid.UUID:
    """Store a map with its points, and delete all but the one before it."""
    made = DatasetMap(
        id=new_id(),
        org_id=dataset.org_id,
        dataset_id=dataset.id,
        model=model,
        count=len(ids),
        aspect=found.aspect,
        regions=[
            {"name": name} | asdict(region)
            for name, region in zip(names, found.regions, strict=True)
        ],
        places=found.places.astype("<u2").tobytes(),
        region_of=found.region_of.astype("<u2").tobytes(),
        oddness=found.oddness.tobytes(),
        near=found.near.astype("<u4").tobytes(),
    )
    rows = np.zeros(len(ids), _POINT)
    rows["fields"], rows["map_size"], rows["n_size"], rows["item_size"] = 3, 16, 4, 16
    rows["map_id"], rows["n"], rows["item_id"] = made.id.bytes, np.arange(len(ids)), ids

    async def as_sent() -> AsyncIterator[bytes]:
        yield b"PGCOPY\n\xff\r\n\x00" + bytes(8)
        for start in range(0, len(rows), 50_000):
            yield rows[start : start + 50_000].tobytes()
        yield b"\xff\xff"

    async with session() as db:
        lock = {"key_share": True}
        still = await db.get(Dataset, dataset.id, with_for_update=lock)
        if still is None or still.deleted_at:
            raise Permanent("The dataset was deleted")
        db.add(made)
        await db.flush()
        raw = await (await db.connection()).get_raw_connection()
        await raw.driver_connection.copy_to_table(
            MapPoint.__tablename__,
            source=as_sent(),
            columns=["map_id", "n", "item_id"],
            format="binary",
        )
        of_dataset = DatasetMap.dataset_id == dataset.id
        kept = select(DatasetMap.id).where(of_dataset).order_by(DatasetMap.id.desc()).limit(_KEPT)
        await db.execute(
            delete(DatasetMap)
            .where(of_dataset, DatasetMap.id.not_in(kept.scalar_subquery()))
            .execution_options(synchronize_session=False)
        )
        await db.commit()
    return made.id


# --- What there is -----------------------------------------------------------------------


class RegionOut(Out):
    """A group of similar items. Its position in the list is its number in region_of."""

    name: str | None
    x: float = Field(description="Where its name goes, from 0 at the left to 1")
    y: float = Field(description="From 0 at the top to 1")
    count: int
    examples: list[int] = Field(description="Typical points")


class MapOut(Out):
    """A map, without its points."""

    id: uuid.UUID
    created_at: datetime
    count: int
    aspect: float = Field(description="Its width divided by its height")
    regions: list[RegionOut]


class MapStatus(Out):
    """The map of a dataset, and what is being done about it."""

    dataset_id: uuid.UUID
    dataset_name: str
    items: int = Field(description="In the dataset, or tasks of the project with an item in it")
    map: MapOut | None
    job: JobOut | None = Field(description="What makes the next map, or failed to")
    reason: str | None = Field(description="Why there can be no map, and what to do about it")


class DatasetMapStatus(MapStatus):
    """The same for a whole dataset, with how much of it is on the map."""

    placed: int = Field(description="How many items are on the map")
    possible: int = Field(description="How many can be on one")


_NO_MODEL = f"A map needs a model that says what is similar. {search.HOW_TO_GET_ONE}"


async def newest(db: AsyncSession, dataset_id: uuid.UUID) -> DatasetMap | None:
    """Return the current map of a dataset, without its packed numbers."""
    query = select(DatasetMap).where(DatasetMap.dataset_id == dataset_id)
    return await db.scalar(query.order_by(DatasetMap.id.desc()).limit(1))


async def map_for(db: AsyncSession, map_id: uuid.UUID, owner: Dataset | Project) -> DatasetMap:
    """Return a map of a dataset, or of a dataset in the organization of a project.

    What it says about the items of a project has to be limited to those that have a task there.

    Args:
        db: The session of the request.
        map_id: Which one.
        owner: What the caller may read.

    Raises:
        Problem: If it is not there any more, or belongs to somebody else.
    """
    made = await db.get(DatasetMap, map_id)
    owns = made is not None and (
        made.dataset_id == owner.id if isinstance(owner, Dataset) else made.org_id == owner.org_id
    )
    if made is None or not owns:
        raise Problem(404, "map_replaced", "There is a newer map. Open this page again to see it")
    return made


async def status_of(db: AsyncSession, dataset: Dataset) -> DatasetMapStatus:
    """Say what there is to see of a dataset."""
    made = await newest(db, dataset.id)
    model = await _embedder(db, dataset.org_id)
    placed = possible = 0
    if made:
        query = select(func.count()).select_from(MapPoint).join(Item, Item.id == MapPoint.item_id)
        placed = await db.scalar(query.where(MapPoint.map_id == made.id)) or 0
    if model:
        those = (Item.dataset_id == dataset.id, search.embeddable(model))
        possible = await db.scalar(select(func.count(Item.id)).where(*those)) or 0
    job = (await _jobs(db, dataset.org_id, [dataset.id])).get(dataset.id)
    status = _status(dataset, dataset.item_count, made, job, has_model=model is not None)
    return DatasetMapStatus(**status.__dict__, placed=placed, possible=possible)


async def statuses_in(db: AsyncSession, project: Project) -> list[MapStatus]:
    """Say what there is to see of each dataset that a project has items of, most tasks first.

    This counts nothing, because every page of a project asks for it, and it may have a million
    tasks.
    """
    maps = select(DatasetMap.id).where(DatasetMap.dataset_id == Dataset.id).correlate(Dataset)
    last = maps.order_by(DatasetMap.id.desc()).limit(1).scalar_subquery()
    # A map made before all items of a project came to it shows nothing of the project.
    is_seen = exists().where(
        MapPoint.map_id == DatasetMap.id,
        Task.item_id == MapPoint.item_id,
        Task.project_id == project.id,
    )
    found = await db.execute(
        select(Dataset, ProjectDataset.task_count, DatasetMap)
        .join(ProjectDataset, ProjectDataset.dataset_id == Dataset.id)
        .outerjoin(DatasetMap, and_(DatasetMap.id == last, is_seen))
        .where(Dataset.id.in_(items.datasets_of(project.id)))
        .where(ProjectDataset.project_id == project.id)
        .order_by(ProjectDataset.task_count.desc(), Dataset.id)
    )
    rows = found.all()
    jobs = await _jobs(db, project.org_id, [dataset.id for dataset, _, _ in rows])
    has_model = await _embedder(db, project.org_id) is not None
    return [
        _status(dataset, count, made, jobs.get(dataset.id), has_model=has_model)
        for dataset, count, made in rows
    ]


async def _embedder(db: AsyncSession, org_id: uuid.UUID) -> search.Embedder | None:
    try:
        return await search.find_embedder(db, org_id)
    except Problem:
        return None


def _status(
    dataset: Dataset, count: int, made: DatasetMap | None, job: Job | None, *, has_model: bool
) -> MapStatus:
    reason = None
    if count == 0:
        reason = "There are no items yet. Add some, and the map follows"
    elif not has_model:
        reason = _NO_MODEL
    if made:  # there is one to look at, whatever is in the way of the next
        reason = None
    is_open = job is not None and job.state in (JobState.QUEUED, JobState.RUNNING)
    has_failed = (
        job is not None and job.state == JobState.FAILED and (made is None or job.id > made.id)
    )
    is_news = (is_open and has_model) or has_failed
    return MapStatus(
        dataset_id=dataset.id,
        dataset_name=dataset.name,
        items=count,
        map=MapOut.model_validate(made) if made else None,
        job=JobOut.model_validate(job) if is_news else None,
        reason=reason,
    )


# --- Finding points ----------------------------------------------------------------------

_BEST = 100
_NAMED = 100  # when more have a word in their names, it says what they show and not which one it is


@dataclass
class Found:
    """Points that match a filter, and how well all of them fit an example or description."""

    count: int
    matches: NDArray[np.bool_] | None  # None without a filter
    closeness: NDArray[np.uint8] | None  # 255 fits best
    best: list[int]
    named: int = 0  # those among them that are called what somebody looks for


def as_base64(numbers: NDArray[Any]) -> str:
    """Return an array the way the API sends it."""
    return base64.b64encode(numbers.tobytes()).decode()


def as_bits(which: NDArray[np.bool_]) -> NDArray[np.uint8]:
    """Return a set of points the way a filter has it. See items.Points."""
    return np.packbits(which, bitorder="little")


def numbers_in(found: bytes | None) -> NDArray[np.int64]:
    """Return the numbers that packed collected in a query."""
    return np.frombuffer(found or b"", ">i4").astype(np.int64)


def packed(n: ColumnElement[int]) -> ColumnElement[bytes]:
    """Return all the numbers of a query as one value, which numbers_in reads."""
    return func.string_agg(func.int4send(n), literal(b""))


async def find(
    db: AsyncSession,
    made: DatasetMap,
    owner: Dataset | Project,
    where: Sequence[ColumnElement[bool]] | None,
    vector: str | None,
    words: str | None = None,
) -> Found:
    """Look for points, among those that belong to a dataset or have a task in a project.

    Args:
        db: The session of the request.
        made: The map.
        owner: A dataset or project that the caller may read.
        where: Conditions on Item for a dataset, and on Task for a project.
        vector: What to compare every point with, as text.
        words: What the vector says. A few items with these words in their names fit best.
    """
    in_project = isinstance(owner, Project)
    matches = closeness = None
    best: list[int] = []
    count = named = 0
    if where is not None:
        one, item_id = (Task, Task.item_id) if in_project else (Item, Item.id)
        query = select(packed(MapPoint.n)).join(one, item_id == MapPoint.item_id)
        matches = np.zeros(made.count, bool)
        chosen = await db.scalar(query.where(MapPoint.map_id == made.id, *where))
        matches[numbers_in(chosen)] = True
        count = int(matches.sum())
    if vector is not None:
        # Every vector is compared, because every point gets a color, so an index is of no use.
        far = ItemEmbedding.embedding.cosine_distance(cast(literal(vector, Text), HALFVEC))
        points = (
            select(MapPoint.n, far.label("far"))
            .join(ItemEmbedding, ItemEmbedding.item_id == MapPoint.item_id)
            .where(MapPoint.map_id == made.id, ItemEmbedding.model == made.model)
        )
        if in_project:
            theirs = and_(Task.item_id == MapPoint.item_id, Task.project_id == owner.id)
            points = points.join(Task, theirs)
        compared = points.subquery()
        all_far = func.string_agg(func.float4send(cast(compared.c.far, REAL)), literal(b""))
        n, far_of_n = (await db.execute(select(packed(compared.c.n), all_far))).one()
        numbers, distance = numbers_in(n), np.frombuffer(far_of_n or b"", ">f4").astype(np.float32)
        closeness = np.zeros(made.count, np.uint8)
        closeness[numbers] = _as_colors(distance)
        order = numbers[np.lexsort((numbers, distance))]
        if matches is None:
            count = len(numbers)
        else:
            order = order[matches[order]]
        if words and (called := await _called(db, made, words)):
            is_named = np.isin(order, called)
            order, named = np.r_[order[is_named], order[~is_named]], int(is_named.sum())
            closeness = np.minimum(closeness, 254)
            closeness[called] = 255
        best = order[:_BEST].tolist()
    return Found(count, matches, closeness, best, named)


async def _called(db: AsyncSession, made: DatasetMap, words: str) -> list[int]:
    """Return the points of the few items that have these words in their names."""
    if len(words) < 3:
        return []
    theirs = Item.dataset_id == made.dataset_id, items.contains(Item.key, words)
    few = select(Item.id).where(*theirs).limit(_NAMED + 1).subquery()
    query = select(MapPoint.n).join(few, few.c.id == MapPoint.item_id)
    found = (await db.scalars(query.where(MapPoint.map_id == made.id))).all()
    return [] if len(found) > _NAMED else list(found)


def _as_colors(distance: NDArray[np.float32]) -> NDArray[np.uint8]:
    """Return 255 for what is closest, down to 0 for what is as far away as most things are.

    What something is compared with is at no distance from itself, and would leave no colors for
    the others, so the scale begins at the closest of those that are apart.
    """
    if not len(distance):
        return np.zeros(0, np.uint8)
    apart = distance[distance > 1e-4]
    low = float(apart.min()) if len(apart) else 0.0
    high = max(float(np.quantile(distance, 0.75)), low + 1e-6)
    return np.clip(255 * (high - distance) / (high - low), 0, 255).round().astype(np.uint8)


async def vector_like(
    db: AsyncSession, made: DatasetMap, owner: Dataset | Project, item_id: uuid.UUID
) -> str:
    """Return the vector of an item, which has to belong to the dataset or project.

    Raises:
        Problem: If it is not there, or has no vector.
    """
    query = select(Item.id).where(Item.id == item_id, Item.dataset_id == made.dataset_id)
    if isinstance(owner, Project):
        query = query.where(exists().where(Task.item_id == Item.id, Task.project_id == owner.id))
    if await db.scalar(query) is None:
        raise Problem(404, "not_found", "This item is not here any more")
    model, vector = await search.item_vector(db, made.org_id, item_id)
    _check_model(made, model)
    return vector


async def vector_of(db: AsyncSession, made: DatasetMap, words: str) -> str:
    """Return the vector of a description.

    Raises:
        Problem: If no model can make one, or another model than that of the map does.
    """
    embedder = await search.find_embedder(db, made.org_id)
    await db.close()  # a slow model must not hold a database connection
    model, vector = await search.text_vector(embedder, words)
    _check_model(made, model)
    return vector


def _check_model(made: DatasetMap, model: str) -> None:
    if model != made.model:
        raise Problem(
            409,
            "map_outdated",
            "This map was made with another model than the one that is used now. Renew the map",
        )


# --- What is at a point ------------------------------------------------------------------


async def items_at(db: AsyncSession, made: DatasetMap, points: Sequence[int]) -> list[MapItem]:
    """Return the items at some points of a dataset's map, in the order of the points."""
    rows = await db.execute(
        select(MapPoint.n, Item)
        .join(Item, Item.id == MapPoint.item_id)
        .where(MapPoint.map_id == made.id, MapPoint.n.in_(points))
    )
    items = dict(rows.all())
    sounds = await sound_urls(db, items.values())
    found = {n: await card_of(item, n, sound_url=sounds.get(item.id)) for n, item in items.items()}
    return [found[n] for n in dict.fromkeys(points) if n in found]


async def tasks_at(
    db: AsyncSession,
    made: DatasetMap,
    project: Project,
    points: Sequence[int],
    *,
    blind: bool,
    knows_models: bool,
) -> list[MapItem]:
    """Return the items at some points with their tasks. Those without a task are left out.

    See cards.map_items for what blind and knows_models leave out.
    """
    rows = await db.execute(
        select(MapPoint.n, Task)
        .join(Task, and_(Task.item_id == MapPoint.item_id, Task.project_id == project.id))
        .where(MapPoint.map_id == made.id, MapPoint.n.in_(points))
    )
    tasks = dict(rows.all())
    at = {task.item_id: n for n, task in tasks.items()}
    chosen = list(tasks.values())
    found = await map_items(db, project, chosen, at, blind=blind, knows_models=knows_models)
    return [
        found[task.id] for n in dict.fromkeys(points) if (task := tasks.get(n)) and task.id in found
    ]


def holder() -> ColumnElement[uuid.UUID]:
    """Return the assignment that has the labels of one. See Assignment: it may have none itself."""
    based_on = func.coalesce(Assignment.based_on, Assignment.id)
    return case((Assignment.version == 0, based_on), else_=Assignment.id)


def is_finished() -> ColumnElement[bool]:
    """Match tasks with final labels."""
    return and_(Task.state == TaskState.DONE, Task.final_assignment_id.is_not(None))


def was_submitted() -> ColumnElement[bool]:
    """Match the attempts of people who labeled a task."""
    return and_(Assignment.stage == Stage.ANNOTATE, Assignment.state == AssignmentState.SUBMITTED)
