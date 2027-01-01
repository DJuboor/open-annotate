"""Finding items by meaning, and finding duplicates.

Models turn items into vectors, so that those that are alike are close to each other. There are
several ways to be alike, such as the same voice or the same words, and each has vectors of its own:
see the package alike, which also holds the models that make them. A connected model server that
looks at pictures or reads texts takes their place.

The vectors of all organizations share one HNSW index. A small dataset is compared vector by vector
instead, which is exact and fast enough.
"""

import asyncio
import base64
import contextlib
import json
import uuid
from collections import Counter, defaultdict
from collections.abc import Awaitable, Callable, Collection, Mapping, Sequence
from dataclasses import dataclass, replace
from itertools import accumulate, batched, combinations, pairwise
from typing import Any, Literal

import httpx
import numpy as np
from pgvector.sqlalchemy import HALFVEC
from pydantic import Field, ValidationError
from sqlalchemy import (
    ARRAY,
    UUID,
    ColumnElement,
    Text,
    and_,
    case,
    cast,
    exists,
    func,
    literal,
    or_,
    select,
    text,
    update,
)
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import undefer

from openannotate_server import net
from openannotate_server.alike import (
    DESCRIBED,
    HEARD,
    NAMES,
    WAYS,
    Way,
    embedder,
    reading,
    running,
    sound,
    speech,
    ways_of,
)
from openannotate_server.assist import (
    ModelBusy,
    ModelError,
    call,
    capabilities_of,
    know,
    openable,
)
from openannotate_server.auth import Caller
from openannotate_server.datasets import apply_edit
from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.items import (
    ItemFilter,
    conditions,
    connection_of,
    thumb_url,
    view_url,
)
from openannotate_server.labels import Modality
from openannotate_server.media.files import Unreachable, Unreadable
from openannotate_server.media.images import LOOK_BYTES, same_look
from openannotate_server.models import (
    Dataset,
    Item,
    ItemEmbedding,
    ItemState,
    Job,
    JobState,
    ModelConnection,
    StorageConnection,
    new_id,
)
from openannotate_server.protocol import EMBEDDING_SIZE, EmbedRequest, EmbedResponse
from openannotate_server.queue import Permanent, Running, enqueue, handler
from openannotate_server.schemas import In

INDEX = "dataset.index"
_BATCH = 64  # the most a model server takes at once
_BATCHES = 4  # sent at the same time
_SECONDS = 10  # of work that are done and stored together
_A_MINUTE = 60
_EXACT_BELOW = 50_000  # vectors in a dataset; comparing this many takes about 40 ms
_NEAR_BITS = 5  # by which the hashes of two images may differ to be compared
_LOOKS_TOGETHER = 10_000
_GROUP_ITEMS = 100


# --- Models that make vectors ------------------------------------------------------------


@dataclass(frozen=True)
class Embedder:
    """What makes the vectors of one way: a connected model server, or else our own models."""

    way: Way
    server: ModelConnection | None = None

    @property
    def name(self) -> str:
        """Return what people call it."""
        return self.server.name if self.server else "OpenAnnotate's own model"


HOW_TO_GET_ONE = (
    "Run `openannotate-server fetch-models` on the server, which downloads a small one. Or start a"
    " server that speaks the OpenAnnotate model protocol, and connect it in the settings under"
    " Models"
)
_SERVED = {Way.LOOK: "image", Way.WORDS: "text"}  # what a connected server can do


def _modalities(model: ModelConnection) -> set[str]:
    """Return the kinds of items that a connected model makes embeddings of."""
    return {m for c in capabilities_of(model) if c.task == "embed" for m in c.modalities}


async def embedders(db: AsyncSession, org_id: uuid.UUID) -> dict[Way, Embedder]:
    """Return what makes the vectors of an organization, for each way that something can make."""
    found = {way: Embedder(way) for way in Way if reading.is_installed(way)}
    models = await db.scalars(
        select(ModelConnection)
        .where(ModelConnection.org_id == org_id, ModelConnection.kind == "http")
        .order_by(ModelConnection.id.desc())  # of several servers the first one wins
    )
    for model in models.all():
        with contextlib.suppress(ModelError):
            await know(db, model)
        can = _modalities(model)
        found |= {way: Embedder(way, model) for way, kind in _SERVED.items() if kind in can}
    return found


async def find_embedder(db: AsyncSession, org_id: uuid.UUID, way: Way) -> Embedder:
    """Return what makes the vectors of a way for an organization.

    Raises:
        Problem: If nothing does, with how to get it.
    """
    if model := (await embedders(db, org_id)).get(way):
        return model
    raise Problem(
        409,
        "no_embedding_model",
        f"Search by meaning needs a model that makes embeddings. {HOW_TO_GET_ONE}",
    )


async def embedders_for(
    db: AsyncSession, dataset: Dataset, among: Collection[Way] = tuple(Way)
) -> list[Embedder]:
    """Return what makes the vectors of a dataset, for what says most about its items first.

    Args:
        db: The session of the request.
        dataset: Where the items are.
        among: The ways that are of interest.

    Raises:
        Problem: If nothing does, or if it can look at none of the items.
    """
    ways = [way for way in ways_of(dataset.modalities) if way in among]
    found = await embedders(db, dataset.org_id)
    if ways and not found.keys() & set(ways):
        await find_embedder(db, dataset.org_id, ways[0])
    models = await usable(db, dataset, [found[way] for way in ways if way in found])
    if not models:
        raise Problem(
            409,
            "nothing_to_search",
            "Nothing in this dataset can be found like this. Words find no curves, and files are"
            " found once they were read",
        )
    return models


async def usable(db: AsyncSession, dataset: Dataset, models: Sequence[Embedder]) -> list[Embedder]:
    """Return those of some models that can look at one item of a dataset at least."""
    here = Item.dataset_id == dataset.id
    some = [await db.scalar(select(exists().where(here, embeddable(m)))) for m in models]
    return [model for model, can in zip(models, some, strict=True) if can]


async def _embed(
    web: httpx.AsyncClient,
    model: ModelConnection,
    *,
    images: Sequence[str] = (),
    texts: Sequence[str] = (),
) -> EmbedResponse:
    """Return the vectors of pictures and texts.

    Raises:
        ModelError: If the server cannot be reached, refuses, or answers with nonsense.
    """
    body = EmbedRequest(images=list(images), texts=list(texts))
    try:
        found = EmbedResponse.model_validate(await call(web, model, "/embed", body.model_dump()))
    except ValidationError as exc:
        raise ModelError("The answer has no vectors") from exc
    if len(found.images) != len(body.images) or len(found.texts) != len(body.texts):
        raise ModelError("The answer leaves out some of the vectors")
    vectors = [v for v in [*found.images, *found.texts] if v is not None]
    if any(len(v) != EMBEDDING_SIZE for v in vectors):
        size = len(vectors[0])
        raise ModelError(f"The model makes vectors of {size} numbers, not of {EMBEDDING_SIZE}")
    return found


# --- Which items can be compared ---------------------------------------------------------

_IS_HEARD = and_(Item.modality.in_(HEARD), Item.peaks_key.is_not(None))


def embeddable(model: Embedder) -> ColumnElement[bool]:
    """Match items that can be compared in the way of a model, as far as one knows beforehand.

    A thumbnail counts as a picture, but not that of a sound or a time series: models see curves
    there, and not what was recorded.
    """
    there: dict[Way, ColumnElement[bool]] = {
        Way.LOOK: Item.thumb_key.is_not(None),
        Way.WORDS: or_(Item.content.is_not(None), Item.file_text.is_not(None)),
        Way.VOICE: _IS_HEARD,
        Way.SOUND: _IS_HEARD,
        Way.SHAPE: Item.view_key.is_not(None),
    }
    if speech.is_installed():
        there[Way.WORDS] |= _IS_HEARD
    if model.server:  # ours only look at what was made when the file was read
        there[Way.LOOK] |= Item.modality == Modality.IMAGE
    kinds = [kind for kind, ways in WAYS.items() if model.way in ways]
    return and_(Item.state == ItemState.READY, Item.modality.in_(kinds), there[model.way])


_IS_OURS = ItemEmbedding.model.startswith("built-in")  # a server never calls its model so


def _unread(model: Embedder, name: str | None) -> list[ColumnElement[bool]]:
    """Match items without a vector of this model. None stands for the name of a server's model.

    That is only known when the server answers, but it is not the name of ours.
    """
    made = ItemEmbedding.model == name if name else ~_IS_OURS
    is_left = ~exists().where(
        ItemEmbedding.item_id == Item.id, ItemEmbedding.way == model.way, made
    )
    if model.way == Way.WORDS:  # what is said is forgotten when a file is read again
        is_left |= _IS_HEARD & Item.file_text.is_(None)
    return [embeddable(model), is_left]


def _seconds(model: Embedder) -> ColumnElement[float]:
    """Return how long reading an item keeps one processor of a laptop busy."""
    length = Item.duration_ms / 1000.0
    if model.way == Way.VOICE:
        return 0.05 * func.least(length, 48)
    if model.way == Way.SOUND:
        return 0.015 * func.least(func.greatest(length, 10), 240)
    if model.way == Way.WORDS:
        writing = 0.09 * func.least(func.greatest(length, 30), 120)
        return case((_IS_HEARD & Item.file_text.is_(None), writing), else_=0.03)
    several = {Modality.VIDEO: 1.7, Modality.VOLUME: 0.6, Modality.POINTCLOUD: 0.4}
    is_large = (Item.modality == Modality.IMAGE) & Item.levels_key.is_not(None)
    return case(
        *((Item.modality == kind, seconds) for kind, seconds in several.items()),
        (is_large, 1.0),
        else_=0.03,
    )


async def effort(db: AsyncSession, dataset: Dataset, model: Embedder) -> float:
    """Return how many seconds one processor needs for what was not read yet."""
    if model.server:
        return 0
    left = select(func.sum(_seconds(model))).where(
        Item.dataset_id == dataset.id, *_unread(model, reading.MADE_BY[model.way])
    )
    return float(await db.scalar(left) or 0)


# --- Reading items -----------------------------------------------------------------------

type Vector = list[float] | None  # None where there is nothing of this kind in an item


async def _from_server(
    web: httpx.AsyncClient,
    model: ModelConnection,
    way: Way,
    items: Sequence[Item],
    connection: StorageConnection | None,
) -> dict[uuid.UUID, Vector]:
    """Return the vectors that a server makes of up to 64 items. What it cannot read is missing."""
    if way == Way.LOOK:
        links = [await thumb_url(i) or await view_url(i, connection) or "" for i in items]
        images = [openable(link, model.url) for link in links]
        seen = (await _embed(web, model, images=images)).images
        return {i.id: v for i, v in zip(items, seen, strict=True) if v is not None}
    parts: dict[uuid.UUID, list[list[float]]] = {item.id: [] for item in items}
    texts = [(item.id, words) for item in items for words in reading.texts_of(item)]
    for some in batched(texts, _BATCH):
        read = (await _embed(web, model, texts=[words for _, words in some])).texts
        for (item_id, _), vector in zip(some, read, strict=True):
            parts[item_id].append(vector)
    found: dict[uuid.UUID, Vector] = {}
    for item_id, vectors in parts.items():
        if len(vectors) > 1:
            whole = running.together([running.unit(np.array(vector)) for vector in vectors])
            found[item_id] = whole.tolist()
        else:
            found[item_id] = vectors[0] if vectors else None
    return found


async def _by_ourselves(
    way: Way, items: Sequence[Item], connection: StorageConnection | None, *, soon: bool
) -> tuple[dict[uuid.UUID, Vector], dict[uuid.UUID, str]]:
    """Return the vectors that our own models make of items, and why others could not be read."""
    found: dict[uuid.UUID, Vector] = {}
    failed: dict[uuid.UUID, str] = {}
    heard = [item for item in items if item.modality in HEARD]
    silent = await _without_speech(heard) if way in (Way.VOICE, Way.WORDS) and heard else set()

    async def read(item: Item) -> None:
        try:
            if item.id in silent:
                vector = None
            else:
                vector = await reading.vector_of(item, way, connection, soon=soon)
            found[item.id] = None if vector is None else vector.tolist()
        except (Unreadable, Unreachable) as exc:
            failed[item.id] = str(exc)

    await asyncio.gather(*(read(item) for item in items))
    return found, failed


async def _without_speech(items: Sequence[Item]) -> set[uuid.UUID]:
    """Return the recordings in which nobody speaks, as far as one knows what they sound like."""
    query = select(ItemEmbedding.item_id, ItemEmbedding.embedding).where(
        ItemEmbedding.item_id.in_([item.id for item in items]),
        ItemEmbedding.way == Way.SOUND,
        ItemEmbedding.model == sound.MODEL,
    )
    async with session() as db:
        rows = (await db.execute(query)).all()
    silent = {row.item_id for row in rows if row.embedding is None}
    if heard := [row for row in rows if row.embedding is not None]:
        vectors = np.array([row.embedding for row in heard], np.float32)
        speaks = await asyncio.to_thread(sound.has_speech, vectors)
        silent |= {row.item_id for row, is_said in zip(heard, speaks, strict=True) if not is_said}
    return silent


async def _write_down(
    items: Sequence[Item], connection: StorageConnection | None, *, soon: bool
) -> dict[uuid.UUID, str]:
    """Keep what is said in recordings as their text. Returns why some could not be read."""
    silent = await _without_speech(items)
    failed: dict[uuid.UUID, str] = {}

    async def write(item: Item) -> None:
        try:
            item.file_text = (
                "" if item.id in silent else await reading.written(item, connection, soon=soon)
            )
        except (Unreadable, Unreachable) as exc:
            failed[item.id] = str(exc)

    await asyncio.gather(*(write(item) for item in items))
    done = [item for item in items if item.id not in failed]
    async with session() as db:
        await db.execute(
            text("""
                UPDATE items SET file_text = new.words
                FROM unnest(
                    CAST(:ids AS uuid[]), CAST(:files AS text[]), CAST(:words AS text[])
                ) AS new (id, uri, words)
                WHERE items.id = new.id AND items.uri = new.uri  -- it may have been replaced
            """),
            {
                "ids": [item.id for item in done],
                "files": [item.uri for item in done],
                "words": [item.file_text for item in done],
            },
        )
        await db.commit()
    return failed


async def _read_some(
    web: httpx.AsyncClient,
    model: Embedder,
    name: str,
    items: Sequence[Item],
    connection: StorageConnection | None,
    *,
    soon: bool = False,
) -> dict[uuid.UUID, str]:
    """Make and store the vectors of some items. Returns why those could not be read that have none.

    Args:
        web: For a connected server.
        model: What makes them.
        name: What the vectors are stored under.
        items: The items. For their words, with their file_text.
        connection: The bucket of their dataset.
        soon: Whether somebody waits for it, who should not be behind thousands of items.
    """
    failed: dict[uuid.UUID, str] = {}
    unwritten = [item for item in items if item.modality in HEARD]
    if model.way == Way.WORDS and (unwritten := [i for i in unwritten if i.file_text is None]):
        failed = await _write_down(unwritten, connection, soon=soon)
        items = [item for item in items if item.id not in failed]
    if model.server is None:
        vectors, others = await _by_ourselves(model.way, items, connection, soon=soon)
        failed |= others
    else:
        answers = await asyncio.gather(
            *(
                _from_server(web, model.server, model.way, part, connection)
                for part in batched(items, _BATCH)
            )
        )
        vectors = {item_id: vector for answer in answers for item_id, vector in answer.items()}
        failed |= {i.id: "The model could not read it" for i in items if i.id not in vectors}
    await _save(name, model.way, vectors)
    return failed


async def _save(model: str, way: Way, vectors: Mapping[uuid.UUID, Vector]) -> None:
    """Store vectors. Items that were deleted meanwhile are left out.

    They are stored in the order of their ids, so that of two jobs with the same items one waits.
    """
    async with session() as db:
        await db.execute(
            text("""
                INSERT INTO item_embeddings (item_id, way, dataset_id, model, embedding)
                SELECT items.id, :way, items.dataset_id, :model, CAST(new.vector AS halfvec)
                FROM unnest(CAST(:ids AS uuid[]), CAST(:vectors AS text[])) AS new (id, vector)
                JOIN items ON items.id = new.id
                ORDER BY items.id
                ON CONFLICT (item_id, way) DO UPDATE
                SET model = excluded.model, embedding = excluded.embedding
            """),
            {
                "model": model,
                "way": way,
                "ids": list(vectors),
                "vectors": [None if v is None else json.dumps(v) for v in vectors.values()],
            },
        )
        await db.commit()


async def _name_of(web: httpx.AsyncClient, model: Embedder) -> str:
    """Return the name that decides which vectors are current. A server tells its own."""
    if model.server is None:
        return reading.MADE_BY[model.way]
    return (await _embed(web, model.server, texts=["hello"])).model


async def embed_some(org_id: uuid.UUID, item_ids: Sequence[uuid.UUID], most: int) -> None:
    """Read those of some items that were not read yet, the last ones first, before all others.

    That ends after a minute or so for each way. What is said in recordings is left out unless it
    is written down already, as that takes longer.

    Args:
        org_id: The organization.
        item_ids: The items.
        most: How many to read at most.

    Raises:
        ModelError: If a server does not answer, or with nonsense.
    """
    async with session() as db:
        models = await embedders(db, org_id)
    async with net.client(seconds=120) as web:
        for model in (models[way] for way in _ORDER if way in models):
            these = (
                func.unnest(cast(list(item_ids), ARRAY(UUID)))
                .table_valued("id", with_ordinality="n")
                .render_derived(name="these")
            )
            name = None if model.server else reading.MADE_BY[model.way]
            seconds = literal(0.0) if model.server else _seconds(model)
            query = (
                select(Item, StorageConnection, seconds)
                .join(these, these.c.id == Item.id)
                .join(Dataset, Dataset.id == Item.dataset_id)
                .outerjoin(StorageConnection, StorageConnection.id == Dataset.connection_id)
                .where(*_unread(model, name))
                .order_by(these.c.n.desc())
                .limit(most)
                .options(undefer(Item.file_text))
            )
            if model.way == Way.WORDS:
                query = query.where(or_(~_IS_HEARD, Item.file_text.is_not(None)))
            async with session() as db:
                rows = (await db.execute(query)).all()
            if not rows:
                continue
            ends = accumulate(seconds for _, _, seconds in rows)
            rows = [row for row, end in zip(rows, ends, strict=True) if end <= _A_MINUTE]
            name = await _name_of(web, model)
            by_dataset = defaultdict[uuid.UUID, list[Any]](list)
            for row in rows:
                by_dataset[row[0].dataset_id].append(row)
            for some in by_dataset.values():
                items = [item for item, _, _ in some]
                await _read_some(web, model, name, items, some[0][1], soon=True)


# --- Jobs that read whole datasets -------------------------------------------------------

AN_HOUR = 3600  # of one processor. What takes longer is only done when somebody asks for it
# Whether anybody speaks is known from the sound, and writing down what is said takes longest.
_ORDER = (Way.LOOK, Way.SHAPE, Way.SOUND, Way.VOICE, Way.WORDS)
_THINGS = {
    Modality.IMAGE: "pictures",
    Modality.VIDEO: "videos",
    Modality.AUDIO: "recordings",
    Modality.TEXT: "texts",
    Modality.CHAT: "chats",
    Modality.DOCUMENT: "documents",
    Modality.SERIES: "time series",
    Modality.VOLUME: "scans",
    Modality.POINTCLOUD: "point clouds",
}


@dataclass(frozen=True)
class Step:
    """One way to compare the items of a dataset, as a part of a job."""

    job: Running
    dataset: Dataset
    connection: StorageConnection | None
    model: Embedder
    seconds: float  # that one processor needs for what was not read yet
    is_wanted: bool  # somebody asked for it, rather than that it comes by itself
    title: str  # in front of what the job says, when it has several steps
    start: float  # of its share of the job, from 0 to 1
    size: float
    reading: float  # share of the step that is reading. The rest is for what comes after

    @property
    def things(self) -> str:
        """Return what the items are that can be compared so."""
        kinds = [k for k in map(Modality, self.dataset.modalities) if self.model.way in WAYS[k]]
        return _THINGS[kinds[0]] if len(kinds) == 1 else "items"

    async def tell_reading(self, share: float, message: str) -> None:
        """Say how much is read."""
        await self._tell(self.reading * share, message)

    async def tell(self, share: float, message: str) -> None:
        """Say how far what comes after reading is."""
        await self._tell(self.reading + (1 - self.reading) * share, message)

    async def _tell(self, share: float, message: str) -> None:
        await self.job.progress(self.start + self.size * share, self.title + message)


async def _chosen(
    db: AsyncSession, dataset: Dataset, way: str | None, *, is_wanted: bool
) -> list[tuple[Embedder, float]]:
    """Return for which ways a job makes vectors, in their order, and how long each takes.

    Without a way these are all that one processor can do in an hour. When somebody asked and there
    is none, it is the one that says most about the items.

    Raises:
        Problem: If nothing makes such vectors, or none of the items can have one.
    """
    wanted = {Way(way)} if way else set(Way)
    models = await embedders_for(db, dataset, wanted)
    if wanted & {Way.VOICE, Way.WORDS} and Way.SOUND not in wanted:
        with contextlib.suppress(Problem):
            models += await embedders_for(db, dataset, [Way.SOUND])
    efforts = [(model, await effort(db, dataset, model)) for model in models]
    if not way:
        efforts = [(model, seconds) for model, seconds in efforts if seconds <= AN_HOUR]
        if is_wanted and not efforts:
            return await _chosen(db, dataset, models[0].way, is_wanted=True)
    return sorted(efforts, key=lambda step: _ORDER.index(step[0].way))


async def each_way(
    job: Running, work: Callable[[Step], Awaitable[dict[str, Any]]], after: float = 0
) -> dict[Way, dict[str, Any]]:
    """Do something for each way in which a job compares the items of a dataset.

    When a model server fails, what needs no server is done before the job fails.

    Args:
        job: The job, with the dataset and maybe a way in its payload.
        work: What to do.
        after: How many seconds it takes for each item besides reading, for the progress.

    Returns:
        What came of it by way. Nothing when nobody asked for it and no model is there.
    """
    way, is_wanted = job.payload.get("way"), job.kind == INDEX or job.created_by is not None
    async with session() as db:
        dataset = await db.get(Dataset, uuid.UUID(job.payload["dataset_id"]))
        if dataset is None or dataset.deleted_at:
            raise Permanent("The dataset was deleted")
        connection = await connection_of(db, dataset)
        try:
            chosen = await _chosen(db, dataset, way, is_wanted=is_wanted)
        except Problem as exc:
            if not is_wanted:
                return {}
            raise Permanent(str(exc.detail)) from exc
    sizes = [seconds + after * dataset.item_count + 1 for _, seconds in chosen]
    starts = np.cumsum([0, *sizes]) / sum(sizes)
    done: dict[Way, dict[str, Any]] = {}
    problem: Permanent | None = None
    for n, (model, seconds) in enumerate(chosen):
        step = Step(
            job,
            dataset,
            connection,
            model,
            seconds,
            is_wanted=is_wanted and way in (None, model.way),
            title=f"{NAMES[model.way].capitalize()}: " if len(chosen) > 1 else "",
            start=float(starts[n]),
            size=float(starts[n + 1] - starts[n]),
            reading=(seconds + 1) / sizes[n],
        )
        try:
            done[model.way] = await work(step)
        except ModelError as exc:
            if isinstance(exc, ModelBusy) and not job.last_try:
                raise
            problem = Permanent(f"{model.name}: {exc}")
            problem.__cause__ = exc
    if problem:
        raise problem
    return done


async def read_items(step: Step) -> dict[str, Any]:
    """Make the vectors that are missing in one way.

    Returns:
        The name that they are stored under, how many were made, and what could not be read.
    """
    model, dataset_id = step.model, step.dataset.id
    done = 0
    failed: list[dict[str, str]] = []
    after = uuid.UUID(int=0)
    async with net.client(seconds=120) as web:
        name = await _name_of(web, model)
        waiting = [Item.dataset_id == dataset_id, *_unread(model, name)]
        async with session() as db:
            total = await db.scalar(select(func.count(Item.id)).where(*waiting)) or 0
        size = _BATCH * _BATCHES
        if step.seconds:
            together = running.AT_ONCE * _SECONDS * total / step.seconds
            size = round(min(max(together, 4 * running.AT_ONCE), size))
        while total:
            async with session() as db:
                query = select(Item).where(*waiting, Item.id > after).order_by(Item.id).limit(size)
                if model.way == Way.WORDS:
                    query = query.options(undefer(Item.file_text))
                items = list(await db.scalars(query))
            if not items:
                break
            after = items[-1].id
            problems = await _read_some(web, model, name, items, step.connection)
            key_of = {item.id: item.key for item in items}
            failed += [{"key": key_of[i], "message": why} for i, why in problems.items()]
            done += len(items)
            about = f"{done:,} of {max(total, done):,} {step.things} read"
            await step.tell_reading(min(done / total, 1), about)
    return {
        "indexed": done - len(failed),
        "failed": len(failed),
        "errors": failed[:50],
        "model": name,
    }


@handler(INDEX, is_long=True)
async def index_items(job: Running) -> dict[str, Any]:
    """Make the vectors of the items of a dataset that have none of the current models."""
    found = (await each_way(job, read_items)).values()
    return {
        "indexed": sum(one["indexed"] for one in found),
        "failed": sum(one["failed"] for one in found),
        "errors": [error for one in found for error in one["errors"]][:50],
        "model": ", ".join(dict.fromkeys(one["model"] for one in found)),
    }


async def index_soon(
    db: AsyncSession, dataset: Dataset, user_id: uuid.UUID | None, way: Way | None = None
) -> Job:
    """Have the new items of a dataset read, unless a job does so. The caller commits."""
    payload = {"dataset_id": str(dataset.id)} | ({"way": way} if way else {})
    waiting = select(Job).where(
        Job.org_id == dataset.org_id,
        Job.kind == INDEX,
        Job.state.in_([JobState.QUEUED, JobState.RUNNING]),
        Job.payload == payload,
    )
    job = await db.scalar(waiting.limit(1))
    return job or enqueue(db, INDEX, payload, org_id=dataset.org_id, created_by=user_id)


@dataclass
class Index:
    """How many items of a dataset can be found in one way."""

    way: Way
    model: str  # the name of what makes the vectors
    indexed: int
    possible: int  # items that the model can look at, indexed or not


async def index_of(db: AsyncSession, dataset: Dataset) -> list[Index]:
    """Say how much of a dataset can be found, for each way that something here can make."""
    models = await embedders(db, dataset.org_id)
    found = []
    for model in (models[way] for way in ways_of(dataset.modalities) if way in models):
        # Which model a server runs is only known when it answers. That it is not one of ours is
        # known, so connecting or removing a server shows that everything has to be read again.
        is_current = (
            ~_IS_OURS if model.server else ItemEmbedding.model == reading.MADE_BY[model.way]
        )
        vectors = select(func.count()).where(
            ItemEmbedding.dataset_id == dataset.id, ItemEmbedding.way == model.way, is_current
        )
        items = select(func.count(Item.id)).where(Item.dataset_id == dataset.id, embeddable(model))
        possible = await db.scalar(items) or 0
        if possible:
            indexed = await db.scalar(vectors) or 0
            found.append(Index(model.way, model.name, indexed, possible))
    return found


# --- Searching ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Wanted:
    """A vector that others are compared with."""

    way: Way
    model: str  # made it, and the vectors that it can be compared with
    vector: str  # as Postgres reads it


@dataclass(frozen=True)
class Hit:
    """An item that was found, in which way, and how close it is, from 0 to 1."""

    item_id: uuid.UUID
    way: Way
    score: float


async def description_vectors(model: Embedder, words: Sequence[str]) -> tuple[str, np.ndarray]:
    """Return the vectors that find what descriptions fit, and the name of the model that made them.

    Raises:
        ModelError: If a connected model does not answer, or with nonsense.
    """
    if model.server is None:
        describe = sound.descriptions if model.way == Way.SOUND else embedder.descriptions
        return reading.MADE_BY[model.way], np.stack(await describe(words))
    name, vectors = "", []
    async with net.client(seconds=30) as web:
        for some in batched(words, _BATCH):
            found = await _embed(web, model.server, texts=some)
            name = found.model
            vectors += found.texts
    return name, np.array(vectors, np.float32)


async def text_vector(model: Embedder, words: str) -> Wanted:
    """Return the vector of a description.

    Raises:
        Problem: If the model does not answer.
    """
    try:
        name, vectors = await description_vectors(model, [words])
    except ModelError as exc:
        raise Problem(502, "model_failed", f"{model.name}: {exc}") from exc
    return Wanted(model.way, name, json.dumps(vectors[0].tolist()))


_NOTHING = {
    Way.LOOK: "There is no picture of this item to compare with others",
    Way.WORDS: "Nothing is said or written in this item",
    Way.VOICE: "Nobody speaks in this item",
    Way.SOUND: "There is nothing to hear in this item",
    Way.SHAPE: "These curves are too short to compare them with others",
}


async def item_vector(
    db: AsyncSession, org_id: uuid.UUID, item_id: uuid.UUID, way: Way | None = None
) -> Wanted:
    """Return the stored vector of an item, without a way the one that says most about it.

    Raises:
        Problem: If there is no such item in the organization, or it has no vector.
    """
    vector = ItemEmbedding.embedding.cast(Text).label("vector")
    rows = (
        await db.execute(
            select(Item.modality, ItemEmbedding.way, ItemEmbedding.model, vector)
            .outerjoin(ItemEmbedding, ItemEmbedding.item_id == Item.id)
            .where(Item.id == item_id, Item.org_id == org_id)
        )
    ).all()
    if not rows:
        raise Problem(404, "not_found", "Item not found")
    ways = [way] if way else WAYS[Modality(rows[0].modality)]
    found = {row.way: row for row in rows}
    for one in ways:
        if one in found and found[one].vector:
            return Wanted(one, found[one].model, found[one].vector)
    if read := [one for one in ways if one in found]:
        raise Problem(409, "nothing_to_compare", _NOTHING[read[0]])
    raise Problem(
        409, "not_indexed", "This item is not in the search index yet. Index its dataset first"
    )


def _comparable(dataset_id: uuid.UUID, wanted: Wanted) -> list[ColumnElement[bool]]:
    """Match the vectors of a dataset that another can be compared with."""
    return [
        ItemEmbedding.dataset_id == dataset_id,
        ItemEmbedding.way == wanted.way,
        ItemEmbedding.model == wanted.model,
        ItemEmbedding.embedding.is_not(None),
    ]


def distance_to(wanted: Wanted) -> ColumnElement[float]:
    """Return how far a vector is from another, from 0 to 2."""
    return ItemEmbedding.embedding.cosine_distance(cast(literal(wanted.vector, Text), HALFVEC))


async def nearest(
    db: AsyncSession,
    dataset_id: uuid.UUID,
    wanted: Wanted,
    limit: int,
    among: ItemFilter | None = None,
) -> list[Hit]:
    """Return the items of a dataset that are closest to a vector.

    With a filter, only what it matches is compared, vector by vector.

    Raises:
        Problem: If the dataset was not indexed with this model.
    """
    some = select(ItemEmbedding.item_id).where(*_comparable(dataset_id, wanted))
    size = await db.scalar(select(func.count()).select_from(some.limit(_EXACT_BELOW).subquery()))
    if not size:
        raise Problem(
            409, "not_indexed", "This dataset has no search index for the current model. Index it"
        )
    if among:
        some = some.where(
            ItemEmbedding.item_id.in_(select(Item.id).where(*conditions(dataset_id, among)))
        )
    elif size >= _EXACT_BELOW:
        found = await _through_index(db, dataset_id, wanted, limit)
        if len(found) == limit:
            return found
    # MATERIALIZED keeps the planner from walking the index of everybody's vectors.
    ours = (
        some.add_columns(distance_to(wanted).label("distance"))
        .cte("ours")
        .prefix_with("MATERIALIZED", dialect="postgresql")
    )
    rows = await db.execute(select(ours).order_by(ours.c.distance, ours.c.item_id).limit(limit))
    return [Hit(row.item_id, wanted.way, max(0.0, 1 - row.distance)) for row in rows]


# How much the items of a dataset differ in how close they are to a description, with our models.
# Measured with pictures of videos, pages of documents, scans and point clouds, with speech, and
# with sounds. In a small dataset, its own spread says more about the two or three that fit.
_SPREAD = {Way.LOOK: 0.012, Way.WORDS: 0.055, Way.SOUND: 0.11}


async def described(
    db: AsyncSession,
    dataset: Dataset,
    words: str,
    limit: int,
    among: ItemFilter | None = None,
    way: Way | None = None,
) -> list[Hit]:
    """Return the items that a description fits best, going by what one sees, reads or hears.

    How close a picture comes to some words says nothing next to how close a text does. So with
    several ways an item counts by the one in which it stands out most from the rest of the dataset.

    Raises:
        Problem: If no model is there, if one does not answer, or if nothing was indexed.
    """
    models = await embedders_for(db, dataset, [way] if way else DESCRIBED)
    await db.close()  # a slow model must not hold a database connection
    best: dict[uuid.UUID, tuple[float, Hit]] = {}
    problems = []
    for model in models:
        wanted = await text_vector(model, words)
        try:
            found = await nearest(db, dataset.id, wanted, limit, among)
        except Problem as exc:  # nothing was read in this way yet
            problems.append(exc)
            continue
        usual, spread = await _usual(db, dataset.id, wanted) if len(models) > 1 else (0, 1)
        if model.server is None:
            spread = _SPREAD[model.way]
        for hit in found:
            stands_out = (hit.score - usual) / spread
            if hit.item_id not in best or stands_out > best[hit.item_id][0]:
                best[hit.item_id] = stands_out, hit
    if len(problems) == len(models):
        raise problems[0]
    in_order = sorted(best.values(), key=lambda found: -found[0])
    return [hit for _, hit in in_order[:limit]]


async def _usual(db: AsyncSession, dataset_id: uuid.UUID, wanted: Wanted) -> tuple[float, float]:
    """Return how close the items of a dataset are to a vector in the mean, and how this differs."""
    near = (1 - distance_to(wanted)).label("near")
    some = select(near).where(*_comparable(dataset_id, wanted)).limit(_EXACT_BELOW).subquery()
    row = await db.execute(select(func.avg(some.c.near), func.stddev_pop(some.c.near)))
    mean, spread = row.one()
    return mean, max(spread, 1e-6)


async def _through_index(
    db: AsyncSession, dataset_id: uuid.UUID, wanted: Wanted, limit: int
) -> list[Hit]:
    """Walk the index until four times as many vectors of the dataset were met as are wanted.

    The walk meets them only roughly in order, so the first ones are not always the closest.
    Returns fewer than asked for when the dataset is a tiny part of the index, or when pgvector is
    older than 0.8, which cannot continue a walk.
    """
    version = await db.scalar(text("SELECT extversion FROM pg_extension WHERE extname = 'vector'"))
    settings = {"hnsw.ef_search": "200"}
    if tuple(int(n) for n in str(version).split(".")[:2]) >= (0, 8):
        settings |= {
            "hnsw.iterative_scan": "relaxed_order",
            "hnsw.max_scan_tuples": "40000",
            "hnsw.scan_mem_multiplier": "8",
        }
    for name, value in settings.items():
        await db.execute(
            text("SELECT set_config(:name, :value, true)"), {"name": name, "value": value}
        )
    distance = distance_to(wanted)
    walked = (
        select(ItemEmbedding.item_id, distance.label("distance"))
        .where(*_comparable(dataset_id, wanted))
        .order_by(distance)
        .limit(4 * limit)
        .cte("walked")
        .prefix_with("MATERIALIZED", dialect="postgresql")
    )
    rows = await db.execute(
        select(walked).order_by(walked.c.distance, walked.c.item_id).limit(limit)
    )
    return [Hit(row.item_id, wanted.way, max(0.0, 1 - row.distance)) for row in rows]


# --- Duplicates --------------------------------------------------------------------------


@dataclass(frozen=True)
class Group:
    """Items that look the same, the one to keep first. ids holds at most a hundred of them."""

    exact: bool
    count: int
    ids: list[uuid.UUID]
    stays: frozenset[uuid.UUID]  # the first one, and those that somebody decided to keep together


def _staying(
    first: uuid.UUID, decisions: Mapping[uuid.UUID, Collection[uuid.UUID]]
) -> frozenset[uuid.UUID]:
    """Return what stays of a group, by the decisions about its items, see keep_duplicates.

    One that an item shares with nobody here was about another group.
    """
    times = Counter(value for values in decisions.values() for value in values)
    return frozenset(
        [first, *(i for i, values in decisions.items() if any(times[v] > 1 for v in values))]
    )


# Which of several duplicates to keep: the one with the most labels, then one that a project has,
# then the largest picture, then the largest file, then the oldest.
_WITH_WORK = """
    WITH work AS (
        SELECT item_id, sum(annotation_count) AS labels FROM tasks
        WHERE item_id IN (SELECT id FROM items WHERE dataset_id = :dataset_id) GROUP BY item_id
    )
"""
_BEST = """
    coalesce(labels, -1) DESC, coalesce(width::bigint * height, 0) DESC,
    coalesce(size_bytes, 0) DESC, id
"""


_ALL = 2**31 - 1


async def duplicates(
    db: AsyncSession,
    dataset_id: uuid.UUID,
    *,
    exact: bool | None = None,
    since: uuid.UUID | None = None,
    most: int = _GROUP_ITEMS,
    even_kept: bool = False,
) -> list[Group]:
    """Return copies of the same file, and different pictures that look almost the same.

    The first item of a group is the one to keep. Copies count once among the look-alikes, as that
    one, so that keeping the first of every group never loses a picture.

    A group that somebody decided to keep is left out until a file joins it that is not part of
    that decision. What was kept before stays then. Among the look-alikes, a decision about one
    copy counts for its file.

    Args:
        db: The session of the request.
        dataset_id: Where to look.
        exact: Only copies, or only look-alikes. None is both.
        since: Only groups with an item that has this id or a later one.
        most: How many ids to return of each group.
        even_kept: Also the groups that somebody decided to keep.
    """
    if since:
        every = await duplicates(db, dataset_id, exact=exact, most=_ALL)
        return [replace(g, ids=g.ids[:most]) for g in every if any(i >= since for i in g.ids)]
    copies = await db.execute(
        text(f"""
            {_WITH_WORK}
            SELECT count(*), (array_agg(id ORDER BY {_BEST}))[1 : :most],
                array_agg(id) FILTER (WHERE kept_with IS NOT NULL),
                array_agg(kept_with) FILTER (WHERE kept_with IS NOT NULL)
            FROM items LEFT JOIN work ON work.item_id = id
            WHERE dataset_id = :dataset_id AND checksum IS NOT NULL
            GROUP BY checksum HAVING count(*) > 1
        """),  # noqa: S608
        {"dataset_id": dataset_id, "most": most},
    )
    groups = []
    kept_as: dict[uuid.UUID, set[uuid.UUID]] = {}  # by the first of some copies
    for count, ids, kept, values in copies.all():
        decisions = {i: [value] for i, value in zip(kept or [], values or [], strict=True)}
        if kept:
            kept_as[ids[0]] = set(values)
        is_kept = len(decisions) == count and len(kept_as[ids[0]]) == 1
        if exact is not False and (even_kept or not is_kept):
            groups.append(Group(True, count, ids, _staying(ids[0], decisions)))
    if exact:
        return _largest_first(groups)
    # Packed into two values, a million hashes arrive without creating an object for each.
    packed = await db.execute(
        text(f"""
            {_WITH_WORK}
            SELECT string_agg(uuid_send(id), '') AS ids, string_agg(int8send(phash), '') AS hashes
            FROM (
                SELECT id, phash FROM (
                    SELECT id, phash, labels, width, height, size_bytes, row_number() OVER (
                        PARTITION BY coalesce(checksum, id::text) COLLATE "C" ORDER BY {_BEST}
                    ) AS copy
                    FROM items LEFT JOIN work ON work.item_id = id
                    WHERE dataset_id = :dataset_id AND look IS NOT NULL
                ) AS looks
                WHERE copy = 1 ORDER BY {_BEST}
            ) AS files
        """),  # noqa: S608
        {"dataset_id": dataset_id},
    )
    ids, hashes = packed.one()
    hashes = np.frombuffer(hashes or b"", ">i8").astype(np.uint64)
    near = await asyncio.to_thread(_suspects, hashes)
    suspects = [uuid.UUID(bytes=ids[16 * n : 16 * n + 16]) for n in near.tolist()]
    looks, kept_with = await _looks_of(db, suspects)
    for item_id, value in kept_with.items():
        kept_as.setdefault(item_id, {value})
    for places in await asyncio.to_thread(look_alikes, hashes[near], looks):
        ids = [suspects[n] for n in places]
        about = {i: kept_as.get(i, set()) for i in ids}
        if even_kept or not set.intersection(*about.values()):
            groups.append(Group(False, len(ids), ids[:most], _staying(ids[0], about)))
    return _largest_first(groups)


async def same_looking(db: AsyncSession, dataset_id: uuid.UUID) -> dict[uuid.UUID, uuid.UUID]:
    """Return one item for all that look the same, by each of their ids. Others are missing."""
    first_of: dict[uuid.UUID, uuid.UUID] = {}
    # Of copies, only the first one stands among the look-alikes, so those groups come first.
    groups = await duplicates(db, dataset_id, most=_ALL, even_kept=True)
    for group in sorted(groups, key=lambda g: g.exact):
        first = first_of.get(group.ids[0], group.ids[0])
        first_of |= dict.fromkeys(group.ids, first)
    return first_of


@dataclass
class Known:
    """How many of the items that came last a dataset had before."""

    processing: int  # not read yet, so nothing is known about them
    copies: int
    alike: int | None  # besides the copies. None where comparing all pictures takes long


_COMPARED = 20_000


async def known_before(db: AsyncSession, dataset: Dataset, since: uuid.UUID) -> Known:
    """Count the items from an id on that are the same file as an earlier one, or look like it."""
    new = [Item.dataset_id == dataset.id, Item.id >= since]
    unread = select(func.count()).where(*new, Item.state == ItemState.PROCESSING)
    if processing := await db.scalar(unread):
        return Known(processing, 0, None)
    before = select(Item.checksum).where(Item.dataset_id == dataset.id, Item.id < since)
    copies = select(func.count()).where(*new, Item.checksum.in_(before))
    known = Known(0, await db.scalar(copies) or 0, None)
    if dataset.item_count <= _COMPARED:
        first_of = await same_looking(db, dataset.id)
        earlier = {first for i, first in first_of.items() if i < since}
        same = sum(i >= since and first in earlier for i, first in first_of.items())
        known.alike = same - known.copies
    return known


async def _looks_of(
    db: AsyncSession, ids: list[uuid.UUID]
) -> tuple[np.ndarray, dict[uuid.UUID, uuid.UUID]]:
    """Return the looks of items as bytes, a row for each, and kept_with of those that have it.

    One that was just deleted is black.
    """
    query = text("""
        SELECT string_agg(coalesce(look, :black), '' ORDER BY n),
            array_agg(id) FILTER (WHERE kept_with IS NOT NULL),
            array_agg(kept_with) FILTER (WHERE kept_with IS NOT NULL)
        FROM unnest(CAST(:ids AS uuid[])) WITH ORDINALITY AS wanted(id, n)
        LEFT JOIN items USING (id)
    """)
    found = await db.execute(query, {"ids": ids, "black": bytes(LOOK_BYTES)})
    packed, kept, values = found.one()
    looks = np.frombuffer(packed or b"", np.uint8).reshape(-1, LOOK_BYTES)
    return looks, dict(zip(kept or [], values or [], strict=True))


def _largest_first(groups: list[Group]) -> list[Group]:
    return sorted(groups, key=lambda g: (-g.count, not g.exact, g.ids[0]))


class KeptWith(In):
    """The decision that an item is part of, see keep_duplicates. null is none."""

    id: uuid.UUID
    kept_with: uuid.UUID | None


async def keep_duplicates(
    db: AsyncSession, dataset: Dataset, ids: Collection[uuid.UUID], caller: Caller
) -> list[KeptWith]:
    """Remember that somebody decided to keep all of a group. The caller commits.

    An item can be in two groups: with its copies, and as one of the look-alikes. So what was kept
    together with one of these before is part of the new decision too.

    Returns:
        What takes it back.
    """
    here = Item.dataset_id == dataset.id
    earlier = select(Item.kept_with).where(here, Item.id.in_(ids), Item.kept_with.is_not(None))
    which = Item.id.in_(ids)
    if values := (await db.scalars(earlier.distinct())).all():
        which = or_(which, Item.kept_with.in_(values))
    rows = select(Item.id, Item.kept_with).where(here, which).order_by(Item.id).with_for_update()
    before = [KeptWith(id=i, kept_with=value) for i, value in await db.execute(rows)]
    if before:
        now = update(Item).where(Item.id.in_([b.id for b in before])).values(kept_with=new_id())
        await db.execute(now)
        detail = {"name": dataset.name, "count": len(before)}
        record(db, dataset.org_id, caller, "items.kept", dataset, **detail)
    return before


async def unkeep_duplicates(
    db: AsyncSession, dataset: Dataset, before: Collection[KeptWith], caller: Caller
) -> None:
    """Take back a decision, with what keep_duplicates returned. The caller commits."""
    query = text("""
        UPDATE items SET kept_with = before.kept_with, updated_at = now()
        FROM unnest(CAST(:ids AS uuid[]), CAST(:values AS uuid[])) AS before(id, kept_with)
        WHERE items.id = before.id AND dataset_id = :dataset_id
    """)
    values = {"ids": [b.id for b in before], "values": [b.kept_with for b in before]}
    await db.execute(query, values | {"dataset_id": dataset.id})
    detail = {"name": dataset.name, "count": len(before)}
    record(db, dataset.org_id, caller, "items.restored", dataset, **detail)


class Staying(In):
    """What stays of one group of duplicates, instead of its first item."""

    exact: bool = Field(description="As the group has it")
    item_ids: list[uuid.UUID] = Field(min_length=1)


async def spare_ones(
    db: AsyncSession,
    dataset_id: uuid.UUID,
    exact: bool | None,
    keep: Sequence[Staying],
    since: uuid.UUID | None,
) -> list[uuid.UUID]:
    """Return the duplicates that could go. exact and since are those of duplicates().

    Of each group its own stays do, or what keep says about it. The first of some copies is among
    the look-alikes as well, so an item can be in two groups: named in one, it stays in both.
    """
    chosen = {(k.exact, k.item_ids[0]): k.item_ids for k in keep}
    named = {i for k in keep for i in k.item_ids}
    spare: dict[uuid.UUID, None] = {}
    for group in await duplicates(db, dataset_id, exact=exact, since=since, most=_ALL):
        lists = [chosen[group.exact, i] for i in group.ids if (group.exact, i) in chosen]
        is_chosen = any(set(ids).issubset(group.ids) for ids in lists)
        spare |= dict.fromkeys(i for i in group.ids if is_chosen or i not in group.stays)
    return [i for i in spare if i not in named]


_EDIT_TOGETHER = 2000


async def edit_duplicates(
    db: AsyncSession,
    dataset: Dataset,
    exact: bool | None,
    action: Literal["add_tags", "delete"],
    tags: list[str],
    keep: Sequence[Staying],
    since: uuid.UUID | None,
    caller: Caller,
) -> tuple[int, Job | None]:
    """Tag or delete all duplicates but those that stay, see spare_ones(). The caller commits.

    Returns:
        How many items that are, and the job that changes them when there are many.
    """
    spare = await spare_ones(db, dataset.id, exact, keep, since)
    if not spare:
        return 0, None
    past = "tagged" if action == "add_tags" else "deleted"
    detail = {"count": len(spare), "duplicates": True} | ({"tags": tags} if tags else {})
    record(db, dataset.org_id, caller, f"items.{past}", dataset, name=dataset.name, **detail)
    if len(spare) <= _EDIT_TOGETHER:
        await apply_edit(db, dataset, spare, action, tags)
        return len(spare), None
    payload = {"dataset_id": str(dataset.id), "exact": exact, "action": action, "tags": tags}
    # Once some are deleted the groups are others, so what was agreed on is written down.
    payload["ids"] = base64.b64encode(b"".join(i.bytes for i in spare)).decode()
    job = enqueue(db, "duplicates.edit", payload, org_id=dataset.org_id, created_by=caller.user.id)
    return len(spare), job


@handler("duplicates.edit")
async def edit_many_duplicates(job: Running) -> dict[str, Any]:
    """Tag or delete the duplicates that somebody decided about."""
    packed = base64.b64decode(job.payload["ids"])
    ids = [uuid.UUID(bytes=packed[n : n + 16]) for n in range(0, len(packed), 16)]
    for start in range(0, len(ids), _EDIT_TOGETHER):
        async with session() as db:
            dataset = await db.get(Dataset, uuid.UUID(job.payload["dataset_id"]))
            if dataset is None or dataset.deleted_at:
                break
            some = ids[start : start + _EDIT_TOGETHER]
            await apply_edit(db, dataset, some, job.payload["action"], job.payload["tags"])
            await db.commit()
        done = min(start + _EDIT_TOGETHER, len(ids))
        await job.progress(done / len(ids), f"{done:,} of {len(ids):,} items")
    return {"items": len(ids)}


def _suspects(hashes: np.ndarray) -> np.ndarray:
    """Return the positions of the images that may look like another one."""
    distinct, group, sizes = np.unique(hashes, return_inverse=True, return_counts=True)
    is_near = sizes > 1
    for side in _close_pairs(distinct):
        is_near[side] = True
    return np.flatnonzero(is_near[group])


def look_alikes(hashes: np.ndarray, looks: np.ndarray) -> list[list[int]]:
    """Group images that are copies of the first one of their group.

    Hashes only say which ones may be, and looks decide. Comparing with the first, and not with any
    member, keeps the frames of a video from joining into one long chain.

    Args:
        hashes: 64-bit hashes of the looks, the images to keep first.
        looks: The looks, as bytes [n, 288].

    Returns:
        Positions by group, for groups of two and more.
    """
    if not len(hashes):
        return []
    leader = np.arange(len(hashes))
    # A camera that stands still makes thousands of images with one hash. Each is compared with the
    # first of them, and not with all the others.
    first_ones = []
    rest = np.arange(len(hashes))
    while len(rest):
        _, first, group = np.unique(hashes[rest], return_index=True, return_inverse=True)
        first_ones.append(rest[first])
        lead = rest[first][group]
        same = _same_looks(looks, lead, rest)
        leader[rest[same]] = lead[same]
        rest = rest[~same]
    left = np.sort(np.concatenate(first_ones))
    a, b = _close_pairs(hashes[left])
    same = _same_looks(looks, left[a], left[b])
    leader[left] = left[_leaders(a[same], b[same], len(left))]
    leader = leader[leader]
    members = defaultdict(list)
    counts = np.bincount(leader, minlength=len(hashes))
    for position in np.flatnonzero(counts[leader] > 1):
        members[int(leader[position])].append(int(position))
    return list(members.values())


def _same_looks(looks: np.ndarray, a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """Return for pairs of positions whether their looks are the same, some thousands at a time."""
    same = np.zeros(len(a), bool)
    for start in range(0, len(a), _LOOKS_TOGETHER):
        some = slice(start, start + _LOOKS_TOGETHER)
        same[some] = same_look(looks[a[some]], looks[b[some]])
    return same


def _close_pairs(hashes: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Return every pair of positions, the smaller first, whose hashes differ in few bits.

    Two hashes that differ in at most five bits agree on at least two of seven bands of bits, so
    only those that share two bands are compared. In a million that takes about five seconds.
    """
    edges = np.linspace(0, 64, _NEAR_BITS + 3).astype(int)
    bands = [((1 << int(high - low)) - 1) << int(low) for low, high in pairwise(edges)]
    masks = [np.uint64(one | other) for one, other in combinations(bands, 2)]
    found = []
    for n, mask in enumerate(masks):
        order = np.argsort(hashes & mask, kind="stable")
        band = (hashes & mask)[order]
        _, starts, sizes = np.unique(band, return_index=True, return_counts=True)
        behind = np.repeat(starts + sizes, sizes) - np.arange(len(band)) - 1
        # Everybody is compared with those behind them in the same bucket, a few million at a time.
        done = 0
        totals = np.cumsum(behind)
        while done < len(band):
            before = totals[done - 1] if done else 0
            upto = max(int(np.searchsorted(totals, before + 4_000_000, "right")), done + 1)
            partners = behind[done:upto]
            one = np.repeat(np.arange(done, upto), partners)
            offsets = np.arange(len(one)) - np.repeat(np.cumsum(partners) - partners, partners) + 1
            a, b = order[one], order[one + offsets]
            differing = hashes[a] ^ hashes[b]
            close = np.bitwise_count(differing) <= _NEAR_BITS
            for earlier in masks[:n]:  # these bands have reported this pair already
                close &= (differing & earlier) != 0
            found.append((np.minimum(a, b)[close], np.maximum(a, b)[close]))
            done = upto
    if not found:
        return np.array([], int), np.array([], int)
    return np.concatenate([a for a, _ in found]), np.concatenate([b for _, b in found])


def _leaders(a: np.ndarray, b: np.ndarray, count: int) -> np.ndarray:
    """Return the leader of each position: an older one that it looks like, or itself.

    Everybody without an older look-alike leads, and takes those that look like them out. That
    repeats with who is left.
    """
    leader = np.arange(count)
    waiting = np.ones(count, bool)
    while len(a):
        has_older = np.zeros(count, bool)
        has_older[b] = True
        leads = waiting & ~has_older
        led = leads[a]
        chosen = np.full(count, count)
        np.minimum.at(chosen, b[led], a[led])
        follows = chosen < count
        leader[follows] = chosen[follows]
        waiting &= ~(leads | follows)
        still = waiting[a] & waiting[b]
        a, b = a[still], b[still]
    return leader
