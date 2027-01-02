"""Maps of datasets: every item is a point, and similar items are close together.

There is a map for each way to compare items, such as by voice and by what is said, see the package
alike. arrange.py computes where the points go. This module brings it the vectors that search.py
keeps, stores what comes back, and answers what the page asks about the points: which ones match a
filter or resemble something, and what the items at some of them are. layers.py says how to color
them.

Points have numbers: n is the position of a point in the packed numbers of its map. Sets of points
travel as bits, see items.Points. A map never changes. A new one is made next to it and starts from
its places, and the old one stays for the people who are looking at it.
"""

import asyncio
import base64
import threading
import time
import uuid
from collections.abc import AsyncIterator, Collection, Mapping, Sequence
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta
from itertools import batched
from typing import Any

import numpy as np
from numpy.typing import NDArray
from pydantic import Field
from sqlalchemy import (
    REAL,
    ColumnElement,
    and_,
    case,
    cast,
    delete,
    exists,
    func,
    literal,
    or_,
    select,
    text,
)
from sqlalchemy.dialects.postgresql import distinct_on
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import undefer

from openannotate_server import items, naming, search
from openannotate_server.alike import DESCRIBED, Way, reading, running, voice, ways_of
from openannotate_server.arrange import SIZE, Arrangement, Axes, arrange, places_of
from openannotate_server.cards import MapItem, card_of, map_items
from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.items import sounds_of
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
from openannotate_server.queue import (
    LATER,
    Cancelled,
    Permanent,
    Running,
    enqueue,
    handler,
    periodic,
)
from openannotate_server.schemas import JobOut, Out
from openannotate_server.vectors import copy, unit, uuids, vectors_of

_CATCH_UP = "maps.catch_up"
_KEPT = 2  # of each way: the newest map, and the one that people may still be looking at
_SAMPLE = 50_000  # vectors that say in which directions all of them differ
_READ_FOR_NAMES = 300  # items of each region


# --- Making a map ------------------------------------------------------------------------


async def renew(
    db: AsyncSession, dataset: Dataset, user_id: uuid.UUID, way: Way | None = None
) -> Job:
    """Have a map made now, unless that is happening already. The caller commits.

    Args:
        db: The session of the request.
        dataset: Of which items.
        user_id: Who asks for it.
        way: How the items are compared. Without it, every map is made that does not take long.
    """
    job = await _job_for(db, dataset, way)
    if job and job.state == JobState.RUNNING:
        return job
    if job and job.state == JobState.QUEUED:
        # It was waiting for more items to come, and for everything that somebody asked for.
        job.run_at, job.created_by = func.now(), job.created_by or user_id
        job.priority, job.message = 0, None
        return job
    payload = {"dataset_id": str(dataset.id)} | ({"way": way} if way else {})
    return enqueue(db, items.MAP, payload, org_id=dataset.org_id, created_by=user_id)


type Jobs = dict[tuple[uuid.UUID, str | None], Job]


async def _jobs(db: AsyncSession, org_id: uuid.UUID, dataset_ids: Collection[uuid.UUID]) -> Jobs:
    """Return the job that is making maps of each dataset, or else its last one.

    There can be one for each way, and one that makes all those that do not take long.
    """
    about, way = Job.payload["dataset_id"].astext, Job.payload["way"].astext
    is_open = Job.state.in_([JobState.RUNNING, JobState.QUEUED])
    jobs = await db.scalars(
        select(Job)
        .where(Job.org_id == org_id, Job.kind == items.MAP, about.in_(map(str, dataset_ids)))
        .order_by(about, way, is_open.desc(), (Job.state == JobState.RUNNING).desc(), Job.id.desc())
        .ext(distinct_on(about, way))
        .execution_options(populate_existing=True)
    )
    return {(uuid.UUID(job.payload["dataset_id"]), job.payload.get("way")): job for job in jobs}


def _is_open(job: Job | None) -> bool:
    return job is not None and job.state in (JobState.QUEUED, JobState.RUNNING)


async def _job_for(
    db: AsyncSession, dataset: Dataset, way: Way | None, jobs: Jobs | None = None
) -> Job | None:
    """Return the job that is making the map of a way, or else the last one that did."""
    jobs = await _jobs(db, dataset.org_id, [dataset.id]) if jobs is None else jobs
    own, every = jobs.get((dataset.id, way)), jobs.get((dataset.id, None))
    if way is None or _is_open(own):
        return own
    if _is_open(every):
        # It leaves out what takes long.
        model = (await search.embedders(db, dataset.org_id)).get(way)
        if model and await search.effort(db, dataset, model) <= search.AN_HOUR:
            return every
        return own
    return max(filter(None, (own, every)), key=lambda job: job.id, default=None)


@periodic(timedelta(minutes=5))
async def look_for_models() -> None:
    """Have old datasets read by models that are new here: after an upgrade, or a download.

    Whoever adds items causes a new map, but nobody adds any to those.
    """
    made_by = {way.value: reading.MADE_BY[way] for way in Way if reading.is_installed(way)}
    async with session() as db:
        did = select(Job.id).where(Job.org_id.is_(None), Job.kind == _CATCH_UP)
        if await db.scalar(did.where(Job.payload == made_by).limit(1)) is None:
            enqueue(db, _CATCH_UP, made_by)
            await db.commit()


@handler(_CATCH_UP)
async def catch_up(job: Running) -> dict[str, int]:
    """Have maps made of every small dataset that lacks one, or has one by an older model of ours.

    The job has the names of our models, for each way in which they compare items.
    """
    wanted = set[uuid.UUID]()
    async with session() as db:
        for way, name in job.payload.items():
            last = (
                select(DatasetMap.model)
                .where(DatasetMap.dataset_id == Dataset.id, DatasetMap.way == way)
                .order_by(DatasetMap.id.desc())
                .limit(1)
                .scalar_subquery()
            )
            is_possible = exists().where(
                Item.dataset_id == Dataset.id, search.embeddable(search.Embedder(Way(way)))
            )
            wanted.update(
                await db.scalars(
                    select(Dataset.id).where(
                        Dataset.deleted_at.is_(None),
                        Dataset.item_count.between(1, items.MAP_BY_ITSELF),
                        or_(last.is_(None), and_(last.startswith("built-in"), last != name)),
                        is_possible,
                    )
                )
            )
        is_queued = exists().where(
            Job.org_id == Dataset.org_id,
            Job.kind == items.MAP,
            Job.state == JobState.QUEUED,
            Job.payload == func.jsonb_build_object("dataset_id", Dataset.id),
        )
        query = select(Dataset.id, Dataset.org_id).where(Dataset.id.in_(wanted), ~is_queued)
        for dataset_id, org_id in (await db.execute(query)).all():
            payload = {"dataset_id": str(dataset_id)}
            enqueue(db, items.MAP, payload, org_id=org_id, priority=LATER)
        await db.commit()
    return {"datasets": len(wanted)}


@handler(items.MAP, is_long=True)
async def make_map(job: Running) -> dict[str, Any]:
    """Read the items that are new, arrange all of them, and store a map, for each way."""
    return {"maps": await search.each_way(job, _make, after=0.001)}


async def _make(step: search.Step) -> dict[str, Any]:
    """Make the map of one way.

    When nobody asked for it, and there is nothing new, the one that is there stays. When there is
    nothing to compare, a map without points says so.
    """
    dataset, way = step.dataset, step.model.way
    read = await search.read_items(step)
    async with session() as db:
        old = await newest(db, dataset.id, way)
        old_ids = await _ids_of(db, old) if old else np.zeros(0, "S16")
        old_places = None
        if old:
            packed = await db.scalar(select(DatasetMap.places).where(DatasetMap.id == old.id))
            old_places = places_of(np.frombuffer(packed, "<u2").reshape(-1, 2), old.aspect)
    model, ids, vectors = await _read(dataset.id, way)
    model = model or read["model"]
    is_same = old and old.model == model and np.array_equal(ids, old_ids) and not read["indexed"]
    if old and is_same and not step.is_wanted:
        return {"map_id": str(old.id), "points": old.count}
    start = None
    if old_places is not None:
        start = np.full(len(ids), np.nan, np.complex64)
        _, now, before = np.intersect1d(ids, old_ids, assume_unique=True, return_indices=True)
        start[now] = old_places[before]
    found = await _arrange(step, vectors, start)
    names: Sequence[str | None] = []
    if found.regions:
        await step.tell(0.9, "Naming what is alike")
        names = await _names(step.model, model, ids, found)
    map_id = await _store(dataset, way, model, ids, found, names)
    if step.is_wanted and not len(ids) and read["failed"]:
        raise Permanent("None of the items could be read, so there is nothing to put on a map")
    return {"map_id": str(map_id), "points": len(ids)}


async def _arrange(
    step: search.Step, vectors: NDArray[np.float32], start: NDArray[np.complex64] | None
) -> Arrangement:
    """Compute a map in a thread, and stop it when the job is cancelled or this process ends."""
    loop, stopped, told = asyncio.get_running_loop(), threading.Event(), time.monotonic()
    message = f"Arranging {len(vectors):,} {step.things}"
    same = voice.SAME if step.model.way == Way.VOICE else None

    def report(share: float) -> None:
        nonlocal told
        if stopped.is_set():
            raise Cancelled
        if time.monotonic() - told > 1:
            told = time.monotonic()
            progress = step.tell(0.9 * share, message)
            asyncio.run_coroutine_threadsafe(progress, loop).result()

    await step.tell(0, message)
    try:
        return await asyncio.to_thread(arrange, vectors, start, report, same)
    except asyncio.CancelledError:
        stopped.set()
        raise


async def _read(
    dataset_id: uuid.UUID, way: Way
) -> tuple[str | None, NDArray[np.bytes_], NDArray[np.float32]]:
    """Return the model that made most vectors of a dataset, the items it read, and the vectors.

    The vectors are reduced as they arrive, so that a million of them fit in memory. The items are
    in the order of their ids. Those with nothing to compare are left out.
    """
    async with session() as db:
        count = func.count()
        is_there = ItemEmbedding.embedding.is_not(None)
        most = await db.execute(
            select(ItemEmbedding.model, count)
            .where(ItemEmbedding.dataset_id == dataset_id, ItemEmbedding.way == way, is_there)
            .group_by(ItemEmbedding.model)
            .order_by(count.desc(), ItemEmbedding.model)
            .limit(1)
        )
        model, total = most.one_or_none() or (None, 0)
        ids, vectors = np.empty(total, "S16"), np.empty((total, 1), np.float32)
        if model is None:
            return None, ids, vectors
        # Drawn by their hash and in order, so that the same items always give the same map.
        some = """
            SELECT item_id, embedding FROM item_embeddings
            WHERE dataset_id = $1 AND way = $2 AND model = $3 AND embedding IS NOT NULL
                AND ($4 = 1 OR uuid_hash_extended(item_id, 1) % $4 = 0)
        """
        every = total // _SAMPLE + 1
        drawn: list[NDArray[np.float32]] = []

        async def draw(rows: NDArray[Any]) -> None:
            drawn.append(unit(rows))

        await copy(db, some + "ORDER BY item_id", dataset_id, way, model, every, take=draw)
        size = voice.SIZE if way == Way.VOICE else SIZE
        axes = await asyncio.to_thread(Axes.of, np.concatenate(drawn), size)
        drawn.clear()
        vectors = np.empty((total, axes.directions.shape[1]), np.float32)
        done = 0

        async def reduce(rows: NDArray[Any]) -> None:
            nonlocal done
            rows = rows[: total - done]  # some may have been added since they were counted
            here = slice(done, done + len(rows))
            ids[here] = rows["id"]
            vectors[here] = await asyncio.to_thread(lambda: axes.reduce(unit(rows)))
            done += len(rows)

        await copy(db, some, dataset_id, way, model, 1, take=reduce)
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


def _made(way: str, model: str) -> ColumnElement[bool]:
    return and_(ItemEmbedding.way == way, ItemEmbedding.model == model)


async def _names(
    model: search.Embedder, made_by: str, ids: NDArray[np.bytes_], found: Arrangement
) -> list[str | None]:
    """Say in a word or two what each region is about, going by some of its items."""
    regions = range(len(found.regions))
    if found.are_same:
        return [f"Voice {region + 1}" for region in regions]
    members = [np.flatnonzero(found.region_of == region) for region in regions]
    some = np.concatenate([m[:: len(m) // _READ_FOR_NAMES + 1] for m in members])
    row_of = {item_id: i for i, item_id in enumerate(uuids(ids[some]))}
    region_of = found.region_of[some].astype(int)
    texts: list[str] | None = None
    async with session() as db:
        vectors, _ = await vectors_of(db, list(row_of), {model.way: made_by})
        if model.way == Way.WORDS:
            texts = [""] * len(some)
            for part in batched(row_of, 1000):
                written = select(Item).where(Item.id.in_(part)).options(undefer(Item.file_text))
                for item in await db.scalars(written):
                    texts[row_of[item.id]] = "\n".join(reading.texts_of(item))
                db.expunge_all()
        elif model.way == Way.LOOK:
            # The list of things to name pictures after says nothing about points, and calls the
            # CT of a neck a dental x-ray.
            no_names = Item.modality.in_([Modality.POINTCLOUD, Modality.VOLUME])
            unseen = await db.scalars(select(Item.id).where(Item.id.in_(list(row_of)), no_names))
            region_of[[row_of[item_id] for item_id in unseen]] = -1
    return await naming.names_for(model, made_by, vectors, region_of, len(regions), texts)


# How Postgres takes a point in a binary COPY.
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


async def _store(
    dataset: Dataset,
    way: Way,
    model: str,
    ids: NDArray[np.bytes_],
    found: Arrangement,
    names: Sequence[str | None],
) -> uuid.UUID:
    """Store a map with its points, and delete all of this way but the one before it."""
    made = DatasetMap(
        id=new_id(),
        org_id=dataset.org_id,
        dataset_id=dataset.id,
        way=way,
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
        same = and_(DatasetMap.dataset_id == dataset.id, DatasetMap.way == way)
        kept = select(DatasetMap.id).where(same).order_by(DatasetMap.id.desc()).limit(_KEPT)
        await db.execute(
            delete(DatasetMap)
            .where(same, DatasetMap.id.not_in(kept.scalar_subquery()))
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


class WayOut(Out):
    """A way to compare the items, and how many are on the map of it."""

    way: Way
    points: int | None = Field(description="null when that map was not made yet")


class MapStatus(Out):
    """A map of a dataset, and what is being done about it."""

    dataset_id: uuid.UUID
    dataset_name: str
    items: int = Field(description="In the dataset, or tasks of the project with an item in it")
    ways: list[WayOut] = Field(
        description="How the items can be compared, each with a map of its own. look: what one "
        "sees. words: what is written or said. voice: who speaks. sound: what it sounds like. "
        "shape: how the curves run. What says most about the items comes first"
    )
    way: Way | None = Field(description="The one that this is about. null when there is none yet")
    map: MapOut | None
    job: JobOut | None = Field(description="What makes the next map, or failed to")
    reason: str | None = Field(description="Why there can be no map, and what to do about it")


class DatasetMapStatus(MapStatus):
    """The same for a whole dataset, with how much of it is on the map."""

    placed: int = Field(description="How many items are on the map")
    possible: int = Field(description="How many can be on one, as far as one knows")
    minutes: int = Field(
        description="About how long reading the others takes, when nothing does it yet"
    )


_NO_MODEL = f"A map needs a model that says what is similar. {search.HOW_TO_GET_ONE}"
_EMPTY = {
    Way.LOOK: "There is no picture of these items to compare",
    Way.WORDS: "No words were found in these items",
    Way.VOICE: "No voice was found in these items",
    Way.SOUND: "No sound was found in these items",
    Way.SHAPE: "These curves are too short to compare them",
}
_MOST = 0.8  # of the points of the largest map: with as many, the one that says most opens first


async def newest_in(
    db: AsyncSession, dataset_ids: Collection[uuid.UUID], *where: ColumnElement[bool]
) -> dict[uuid.UUID, dict[Way, DatasetMap]]:
    """Return the current maps of some datasets, without their packed numbers."""
    last = (
        select(DatasetMap.id)
        .where(DatasetMap.dataset_id.in_(dataset_ids))
        .order_by(DatasetMap.dataset_id, DatasetMap.way, DatasetMap.id.desc())
        .ext(distinct_on(DatasetMap.dataset_id, DatasetMap.way))
    )
    found: dict[uuid.UUID, dict[Way, DatasetMap]] = {i: {} for i in dataset_ids}
    for made in await db.scalars(select(DatasetMap).where(DatasetMap.id.in_(last), *where)):
        found[made.dataset_id][Way(made.way)] = made
    return found


async def newest(
    db: AsyncSession, dataset_id: uuid.UUID, way: Way | None = None
) -> DatasetMap | None:
    """Return the current map of a way, and without one the map that opens first."""
    found = (await newest_in(db, [dataset_id]))[dataset_id]
    if way:
        return found.get(way)
    modalities = await db.scalar(select(Dataset.modalities).where(Dataset.id == dataset_id))
    return opening(found, ways_of(modalities or {}))


def opening(maps: Mapping[Way, DatasetMap], order: Sequence[Way]) -> DatasetMap | None:
    """Return the map that opens first: what says most, among those with most of the items."""
    enough = _MOST * max((made.count for made in maps.values()), default=0)
    return next((m for way in order if (m := maps.get(way)) and m.count >= max(enough, 1)), None)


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


async def status_of(db: AsyncSession, dataset: Dataset, way: Way | None = None) -> DatasetMapStatus:
    """Say what there is to see of a dataset.

    Args:
        db: The session of the request.
        dataset: The dataset.
        way: How the items are compared. Without it, or when they cannot be compared so, this is
            about the map that opens first.
    """
    order = ways_of(dataset.modalities)
    made_by = await search.embedders(db, dataset.org_id)
    models = {
        model.way: model
        for model in await search.usable(db, dataset, [made_by[w] for w in order if w in made_by])
    }
    there = (await newest_in(db, [dataset.id]))[dataset.id]
    ways = [
        WayOut(way=w, points=m.count if (m := there.get(w)) else None)
        for w in order
        if w in models or w in there
    ]
    first = opening(there, order)
    if way not in {w.way for w in ways}:
        way = Way(first.way) if first else next((w.way for w in ways), None)
    made, model = there.get(way) if way else None, models.get(way) if way else None
    job = await _job_for(db, dataset, way)
    has_model = any(w in made_by for w in order)
    status = _status(dataset, dataset.item_count, ways, way, made, job, has_model=has_model)
    placed = possible = seconds = 0
    if made:
        query = select(func.count()).select_from(MapPoint).join(Item, Item.id == MapPoint.item_id)
        placed = await db.scalar(query.where(MapPoint.map_id == made.id)) or 0
    if model:
        has_nothing = exists().where(
            ItemEmbedding.item_id == Item.id,
            ItemEmbedding.way == way,
            ItemEmbedding.embedding.is_(None),
        )
        those = (Item.dataset_id == dataset.id, search.embeddable(model), ~has_nothing)
        possible = await db.scalar(select(func.count(Item.id)).where(*those)) or 0
        if possible > placed and not _is_open(job):
            seconds = await search.effort(db, dataset, model)
    return DatasetMapStatus(
        **status.__dict__,
        placed=placed,
        possible=possible,
        minutes=round(seconds / running.AT_ONCE / 60),
    )


async def statuses_in(
    db: AsyncSession, project: Project, way: Way | None = None
) -> list[MapStatus]:
    """Say what there is to see of each dataset that a project has items of, most tasks first.

    This counts nothing, because every page of a project asks for it, and it may have a million
    tasks.
    """
    found = await db.execute(
        select(Dataset, ProjectDataset.task_count)
        .join(ProjectDataset, ProjectDataset.dataset_id == Dataset.id)
        .where(Dataset.id.in_(items.datasets_of(project.id)))
        .where(ProjectDataset.project_id == project.id)
        .order_by(ProjectDataset.task_count.desc(), Dataset.id)
    )
    rows = found.all()
    ids = [dataset.id for dataset, _ in rows]
    # A map made before all items of a project came to it shows nothing of the project.
    is_seen = exists().where(
        MapPoint.map_id == DatasetMap.id,
        Task.item_id == MapPoint.item_id,
        Task.project_id == project.id,
    )
    maps = await newest_in(db, ids, is_seen)
    jobs = await _jobs(db, project.org_id, ids)
    made_by = await search.embedders(db, project.org_id)
    statuses = []
    for dataset, count in rows:
        there, order = maps[dataset.id], ways_of(dataset.modalities)
        first = opening(there, order)
        made = (there.get(way) if way else None) or first
        about = Way(made.way) if made else next(iter(order), None)
        ways = [WayOut(way=w, points=there[w].count) for w in order if w in there]
        job = await _job_for(db, dataset, about, jobs)
        has_model = any(w in made_by for w in order)
        statuses.append(_status(dataset, count, ways, about, made, job, has_model=has_model))
    return statuses


def _status(
    dataset: Dataset,
    count: int,
    ways: list[WayOut],
    way: Way | None,
    made: DatasetMap | None,
    job: Job | None,
    *,
    has_model: bool,
) -> MapStatus:
    reason = None
    if made and made.count:  # there is one to look at, whatever is in the way of the next
        pass
    elif count == 0:
        reason = "There are no items yet. Add some, and the map follows"
    elif not has_model:
        reason = _NO_MODEL
    elif made:
        reason = _EMPTY[Way(made.way)]
    has_failed = (
        job is not None and job.state == JobState.FAILED and (made is None or job.id > made.id)
    )
    is_news = (_is_open(job) and has_model) or has_failed
    return MapStatus(
        dataset_id=dataset.id,
        dataset_name=dataset.name,
        items=count,
        ways=ways,
        way=way,
        map=MapOut.model_validate(made) if made and made.count else None,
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
    wanted: search.Wanted | None,
    words: str | None = None,
) -> Found:
    """Look for points, among those that belong to a dataset or have a task in a project.

    Args:
        db: The session of the request.
        made: The map.
        owner: A dataset or project that the caller may read.
        where: Conditions on Item for a dataset, and on Task for a project.
        wanted: What to compare every point with. That can be in another way than the map: nobody
            can describe a voice, but what it says.
        words: What people typed. A few items with these words in their names fit best.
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
    if wanted or words:
        closeness = np.zeros(made.count, np.uint8)
        order = np.zeros(0, np.int64)
        if wanted:
            order, distance = await _compared(db, made, owner, wanted)
            closeness[order] = _as_colors(distance)
        if words and (called := await _called(db, made, owner, words)):
            order = np.r_[called, order[~np.isin(order, called)]]
            closeness = np.minimum(closeness, 254)
            closeness[called] = 255
            is_named = np.ones(len(called), bool) if matches is None else matches[called]
            named = int(is_named.sum())
        if matches is None:
            count = len(order)
        else:
            order = order[matches[order]]
        best = order[:_BEST].tolist()
    return Found(count, matches, closeness, best, named)


async def _compared(
    db: AsyncSession, made: DatasetMap, owner: Dataset | Project, wanted: search.Wanted
) -> tuple[NDArray[np.int64], NDArray[np.float32]]:
    """Return the points of a map and how far each is from a vector, the closest first.

    Every vector is compared, because every point gets a color, so an index is of no use.
    """
    points = (
        select(MapPoint.n, search.distance_to(wanted).label("far"))
        .join(ItemEmbedding, ItemEmbedding.item_id == MapPoint.item_id)
        .where(
            MapPoint.map_id == made.id,
            _made(wanted.way, wanted.model),
            ItemEmbedding.embedding.is_not(None),
        )
    )
    if isinstance(owner, Project):
        theirs = and_(Task.item_id == MapPoint.item_id, Task.project_id == owner.id)
        points = points.join(Task, theirs)
    compared = points.subquery()
    all_far = func.string_agg(func.float4send(cast(compared.c.far, REAL)), literal(b""))
    n, far_of_n = (await db.execute(select(packed(compared.c.n), all_far))).one()
    numbers, distance = numbers_in(n), np.frombuffer(far_of_n or b"", ">f4").astype(np.float32)
    order = np.lexsort((numbers, distance))
    return numbers[order], distance[order]


async def _called(
    db: AsyncSession, made: DatasetMap, owner: Dataset | Project, words: str
) -> list[int]:
    """Return the points of the few items that have these words in their names."""
    if len(words) < 3:
        return []
    theirs = Item.dataset_id == made.dataset_id, items.contains(Item.key, words)
    few = select(Item.id).where(*theirs).limit(_NAMED + 1).subquery()
    query = select(MapPoint.n).join(few, few.c.id == MapPoint.item_id)
    if isinstance(owner, Project):
        query = query.join(
            Task, and_(Task.item_id == MapPoint.item_id, Task.project_id == owner.id)
        )
    found = (await db.scalars(query.where(MapPoint.map_id == made.id).order_by(MapPoint.n))).all()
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
) -> search.Wanted:
    """Return the vector of an item, which has to belong to the dataset or project.

    Raises:
        Problem: If it is not there, or has no vector.
    """
    query = select(Item.id).where(Item.id == item_id, Item.dataset_id == made.dataset_id)
    if isinstance(owner, Project):
        query = query.where(exists().where(Task.item_id == Item.id, Task.project_id == owner.id))
    if await db.scalar(query) is None:
        raise Problem(404, "not_found", "This item is not here any more")
    wanted = await search.item_vector(db, made.org_id, item_id, Way(made.way))
    _check_model(made, wanted)
    return wanted


async def vector_of(db: AsyncSession, made: DatasetMap, words: str) -> search.Wanted | None:
    """Return what the points of a map can be compared with to find what a description fits.

    Nobody can describe a voice, but what it says, or else what it sounds like. Nothing describes
    a curve, so None is returned for those.

    Raises:
        Problem: If no model can make a vector, or another model than that of the map does.
    """
    way = Way(made.way)
    for one in (Way.WORDS, Way.SOUND) if way == Way.VOICE else (way,) if way in DESCRIBED else ():
        here = ItemEmbedding.dataset_id == made.dataset_id, ItemEmbedding.way == one
        was_read = exists().where(*here, ItemEmbedding.embedding.is_not(None))
        if one != way and not await db.scalar(select(was_read)):
            continue
        model = await search.find_embedder(db, made.org_id, one)
        await db.close()  # a slow model must not hold a database connection
        wanted = await search.text_vector(model, words)
        if one == way:
            _check_model(made, wanted)
        return wanted
    return None


def _check_model(made: DatasetMap, wanted: search.Wanted) -> None:
    if wanted.model != made.model:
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
    sounds = await sounds_of(db, items.values())
    found = {n: await card_of(item, n, sound=sounds.get(item.id)) for n, item in items.items()}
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
