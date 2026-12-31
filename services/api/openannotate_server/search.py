"""Finding items by meaning, and finding duplicates.

A model turns pictures and texts into vectors, so that things that mean the same are close to each
other. That is a connected model server, or else the models inside this one, in embedder.py. The
vectors of all organizations share one HNSW index. A small dataset is compared vector by vector
instead, which is exact and fast enough.
"""

import asyncio
import base64
import contextlib
import json
import uuid
from collections import Counter, defaultdict
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass, replace
from itertools import batched, combinations, groupby, pairwise
from typing import Any, Literal

import httpx
import numpy as np
import obstore
from pgvector.sqlalchemy import HALFVEC
from pydantic import Field, ValidationError
from sqlalchemy import (
    ColumnElement,
    Text,
    and_,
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

from openannotate_server import embedder, net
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
from openannotate_server.storage import own

INDEX = "dataset.index"
_BATCH = 64  # the most a model server takes at once
_BATCHES = 4  # sent at the same time
_TEXT_LENGTH = 2000  # models that embed text read less than this
_EXACT_BELOW = 50_000  # vectors in a dataset; comparing this many takes about 40 ms
_NEAR_BITS = 5  # by which the hashes of two images may differ to be compared
_LOOKS_TOGETHER = 10_000
_GROUP_ITEMS = 100


# --- Models that make embeddings ---------------------------------------------------------


@dataclass(frozen=True)
class BuiltIn:
    """The models of embedder.py, where a model connection could be."""

    name: str = "OpenAnnotate's own model"


Embedder = ModelConnection | BuiltIn
HOW_TO_GET_ONE = (
    "Run `openannotate-server fetch-models` on the server, which downloads a small one. Or start a"
    " server that speaks the OpenAnnotate model protocol, and connect it in the settings under"
    " Models"
)


def _modalities(model: ModelConnection) -> set[str]:
    """Return the kinds of items that a connected model makes embeddings of."""
    return {m for c in capabilities_of(model) if c.task == "embed" for m in c.modalities}


async def find_embedder(db: AsyncSession, org_id: uuid.UUID) -> Embedder:
    """Return what makes embeddings for an organization: its model server, or the built-in models.

    Raises:
        Problem: If there is neither, with how to get one.
    """
    models = await db.scalars(
        select(ModelConnection)
        .where(ModelConnection.org_id == org_id, ModelConnection.kind == "http")
        .order_by(ModelConnection.id)
    )
    for model in models.all():
        with contextlib.suppress(ModelError):
            await know(db, model)
        if _modalities(model):
            return model
    if embedder.is_installed():
        return BuiltIn()
    raise Problem(
        409,
        "no_embedding_model",
        f"Search by meaning needs a model that makes embeddings. {HOW_TO_GET_ONE}",
    )


async def embedder_for(db: AsyncSession, dataset: Dataset) -> Embedder:
    """Return what makes embeddings for a dataset.

    Raises:
        Problem: If nothing does, or if it can look at none of the items.
    """
    model = await find_embedder(db, dataset.org_id)
    some = exists().where(Item.dataset_id == dataset.id, embeddable(model))
    if not await db.scalar(select(some)):
        raise Problem(
            409,
            "nothing_to_search",
            f"{model.name} cannot look at any item of this dataset. Recordings and time series can"
            " never be searched by meaning, and other files only after they were read",
        )
    return model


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


# --- Making the index --------------------------------------------------------------------


def embeddable(model: Embedder) -> ColumnElement[bool]:
    """Match items that a model can look at.

    A thumbnail counts as a picture, but not that of a sound or a time series: models see curves
    there, and not what was recorded.
    """
    is_built_in = isinstance(model, BuiltIn)
    can = {"image", "text"} if is_built_in else _modalities(model)
    kinds: list[ColumnElement[bool]] = []
    if "image" in can:
        kinds.append(and_(Item.thumb_key.isnot(None), Item.modality.not_in(["audio", "series"])))
        if not is_built_in:  # that one only looks at thumbnails
            kinds.append(Item.modality == "image")
    if "text" in can:
        kinds.append(Item.modality.in_(["text", "chat"]) & Item.content.isnot(None))
    return and_(Item.state == ItemState.READY, or_(*kinds))


def words_of(item: Item) -> str:
    """Return the text that stands for a text or chat."""
    content = item.content or {}
    if isinstance(content.get("text"), str):
        return content["text"][:_TEXT_LENGTH].strip() or item.key
    said = [str(content["topic"])] if content.get("topic") else []
    for message in [*content.get("messages", []), *content.get("responses", [])]:
        if message.get("role") == "system":
            continue  # the same in every chat, so it says nothing about this one
        parts = message.get("content")
        parts = parts if isinstance(parts, list) else [{"text": parts}]
        said += [p["text"] for p in parts if isinstance(p, dict) and isinstance(p.get("text"), str)]
    return "\n".join(said)[:_TEXT_LENGTH].strip() or item.key


async def _thumbnail(item: Item) -> bytes:
    """Return the thumbnail of an item from storage, or nothing when it is gone."""
    try:
        found = await obstore.get_async(own().store, item.thumb_key or "")
        return bytes(await found.bytes_async())
    except FileNotFoundError:
        return b""


async def _embed_items(
    web: httpx.AsyncClient,
    model: Embedder,
    items: list[Item],
    connection: StorageConnection | None,
    soon: bool = False,
) -> list[list[float] | None]:
    """Return the vectors of up to 64 items, None for files the model cannot read."""
    texts = [i for i in items if i.content is not None]
    pictures = [i for i in items if i.content is None]
    if isinstance(model, BuiltIn):
        files = await asyncio.gather(*(_thumbnail(i) for i in pictures))
        seen = await embedder.pictures(files, soon)
        read = await embedder.texts([words_of(i) for i in texts], soon)
        made = dict(zip([i.id for i in [*pictures, *texts]], [*seen, *read], strict=True))
        return [None if (v := made[i.id]) is None else v.tolist() for i in items]
    links = [await thumb_url(i) or await view_url(i, connection) or "" for i in pictures]
    images = [openable(link, model.url) for link in links]
    words = [words_of(i) for i in texts]
    found = await _embed(web, model, images=images, texts=words)
    vectors = dict(zip([i.id for i in pictures], found.images, strict=True))
    vectors |= dict(zip([i.id for i in texts], found.texts, strict=True))
    return [vectors[i.id] for i in items]


async def _save(model: str, vectors: dict[uuid.UUID, list[float]]) -> None:
    """Store vectors. Items that were deleted meanwhile are left out.

    They are stored in the order of their ids, so that of two jobs with the same items one waits.
    """
    async with session() as db:
        await db.execute(
            text("""
                INSERT INTO item_embeddings (item_id, dataset_id, model, embedding)
                SELECT items.id, items.dataset_id, :model, CAST(new.vector AS halfvec)
                FROM unnest(CAST(:ids AS uuid[]), CAST(:vectors AS text[])) AS new (id, vector)
                JOIN items ON items.id = new.id
                ORDER BY items.id
                ON CONFLICT (item_id) DO UPDATE
                SET model = excluded.model, embedding = excluded.embedding
            """),
            {
                "model": model,
                "ids": list(vectors),
                "vectors": [json.dumps(v) for v in vectors.values()],
            },
        )
        await db.commit()


async def index_soon(db: AsyncSession, dataset: Dataset, user_id: uuid.UUID | None) -> Job:
    """Have the new items of a dataset embedded, unless a job does so. The caller commits."""
    payload = {"dataset_id": str(dataset.id)}
    waiting = select(Job).where(
        Job.org_id == dataset.org_id,
        Job.kind == INDEX,
        Job.state.in_([JobState.QUEUED, JobState.RUNNING]),
        Job.payload.contains(payload),
    )
    job = await db.scalar(waiting.limit(1))
    return job or enqueue(db, INDEX, payload, org_id=dataset.org_id, created_by=user_id)


@handler(INDEX, is_long=True)
async def index_items(job: Running) -> dict[str, Any]:
    """Embed the items of a dataset that have no vector of the current model."""
    dataset_id = uuid.UUID(job.payload["dataset_id"])
    async with session() as db:
        dataset = await db.get(Dataset, dataset_id)
        if dataset is None or dataset.deleted_at:
            raise Permanent("The dataset was deleted")
        connection = await connection_of(db, dataset)
        try:
            model = await find_embedder(db, dataset.org_id)
        except Problem as exc:
            raise Permanent(str(exc.detail)) from exc
    try:
        return await _index(job, dataset_id, connection, model)
    except ModelError as exc:
        if isinstance(exc, ModelBusy) and not job.last_try:
            raise
        raise Permanent(f"{model.name}: {exc}") from exc


async def _index(
    job: Running,
    dataset_id: uuid.UUID,
    connection: StorageConnection | None,
    model: Embedder,
) -> dict[str, Any]:
    done = 0
    failed: list[str] = []
    after = uuid.UUID(int=0)
    async with net.client(seconds=120) as web:
        name = await _name_of(web, model)
        current = exists().where(ItemEmbedding.item_id == Item.id, ItemEmbedding.model == name)
        waiting = [Item.dataset_id == dataset_id, embeddable(model), ~current]
        async with session() as db:
            total = await db.scalar(select(func.count()).select_from(Item).where(*waiting)) or 0
        while True:
            async with session() as db:
                query = select(Item).where(*waiting, Item.id > after).order_by(Item.id)
                items = list(await db.scalars(query.limit(_BATCH * _BATCHES)))
            if not items:
                break
            after = items[-1].id
            batches = [items[n : n + _BATCH] for n in range(0, len(items), _BATCH)]
            answers = await asyncio.gather(
                *(_embed_items(web, model, batch, connection) for batch in batches)
            )
            vectors = dict(zip((i.id for i in items), (v for a in answers for v in a), strict=True))
            failed += [i.key for i in items if vectors[i.id] is None]
            await _save(name, {i: v for i, v in vectors.items() if v is not None})
            done += len(items)
            await job.progress(done / max(total, 1), f"{done:,} of {total:,} items")
    return {
        "indexed": done - len(failed),
        "failed": len(failed),
        "errors": [{"key": key, "message": "The model could not read it"} for key in failed[:50]],
        "model": name,
    }


async def _name_of(web: httpx.AsyncClient, model: Embedder) -> str:
    """Return the name that decides which vectors are current. A server tells its own."""
    if isinstance(model, BuiltIn):
        return embedder.MODEL
    return (await _embed(web, model, texts=["hello"])).model


async def embed_some(org_id: uuid.UUID, item_ids: Sequence[uuid.UUID]) -> None:
    """Embed these items before all others, as far as the model can look at them.

    Raises:
        Problem: If no model makes embeddings here.
        ModelError: If it does not answer, or with nonsense.
    """
    async with session() as db:
        model = await find_embedder(db, org_id)
        query = (
            select(Item, StorageConnection)
            .join(Dataset, Dataset.id == Item.dataset_id)
            .outerjoin(StorageConnection, StorageConnection.id == Dataset.connection_id)
            .where(Item.id.in_(item_ids), embeddable(model))
            .order_by(Dataset.id)
        )
        rows = (await db.execute(query)).all()
    async with net.client(seconds=120) as web:
        name = await _name_of(web, model)
        for _, group in groupby(rows, key=lambda row: row[0].dataset_id):
            for part in batched(group, _BATCH):
                items, connection = [item for item, _ in part], part[0][1]
                vectors = await _embed_items(web, model, items, connection, soon=True)
                found = zip(items, vectors, strict=True)
                await _save(name, {i.id: v for i, v in found if v is not None})


@dataclass
class Index:
    """What search by meaning can find in a dataset."""

    model: str | None  # the name of what makes embeddings; without it there is no search
    indexed: int
    possible: int  # items that the model can look at, indexed or not


async def index_of(db: AsyncSession, dataset: Dataset) -> Index:
    """Say how much of a dataset can be searched by meaning."""
    try:
        model = await find_embedder(db, dataset.org_id)
    except Problem:
        return Index(None, 0, 0)
    # Which model a server runs is only known when it answers. That it is not the built-in one is
    # known, so connecting or removing a server shows that everything has to be indexed again.
    is_ours = ItemEmbedding.model == embedder.MODEL
    vectors = select(func.count()).select_from(ItemEmbedding)
    vectors = vectors.where(is_ours if isinstance(model, BuiltIn) else ~is_ours)
    indexed = await db.scalar(vectors.where(ItemEmbedding.dataset_id == dataset.id)) or 0
    items = select(func.count(Item.id)).where(Item.dataset_id == dataset.id, embeddable(model))
    return Index(model.name, indexed, await db.scalar(items) or 0)


# --- Searching ---------------------------------------------------------------------------


async def description_vectors(model: Embedder, words: Sequence[str]) -> tuple[str, np.ndarray]:
    """Return the vectors that find what descriptions fit, and the name of the model that made them.

    Raises:
        ModelError: If a connected model does not answer, or with nonsense.
    """
    if isinstance(model, BuiltIn):
        return embedder.MODEL, np.stack(await embedder.descriptions(words))
    name, vectors = "", []
    async with net.client(seconds=30) as web:
        for n in range(0, len(words), _BATCH):
            found = await _embed(web, model, texts=words[n : n + _BATCH])
            name = found.model
            vectors += found.texts
    return name, np.array(vectors, np.float32)


async def text_vector(model: Embedder, words: str) -> tuple[str, str]:
    """Return the vector of a description, and the name of the model that made it.

    Raises:
        Problem: If the model does not answer.
    """
    try:
        name, vectors = await description_vectors(model, [words])
    except ModelError as exc:
        raise Problem(502, "model_failed", f"{model.name}: {exc}") from exc
    return name, json.dumps(vectors[0].tolist())


async def item_vector(db: AsyncSession, org_id: uuid.UUID, item_id: uuid.UUID) -> tuple[str, str]:
    """Return the stored vector of an item, and the name of the model that made it.

    Raises:
        Problem: If there is no such item in the organization, or it has no vector.
    """
    row = (
        await db.execute(
            select(Item.id, ItemEmbedding.model, ItemEmbedding.embedding.cast(Text).label("vector"))
            .outerjoin(ItemEmbedding, ItemEmbedding.item_id == Item.id)
            .where(Item.id == item_id, Item.org_id == org_id)
        )
    ).one_or_none()
    if row is None:
        raise Problem(404, "not_found", "Item not found")
    if row.model is None:
        raise Problem(
            409, "not_indexed", "This item is not in the search index yet. Index its dataset first"
        )
    return row.model, row.vector


async def nearest(
    db: AsyncSession,
    dataset_id: uuid.UUID,
    model: str,
    vector: str,
    limit: int,
    among: ItemFilter | None = None,
) -> list[tuple[uuid.UUID, float]]:
    """Return the items of a dataset closest to a vector (as text), with a score from 0 to 1.

    With a filter, only what it matches is compared, vector by vector.

    Raises:
        Problem: If the dataset was not indexed with this model.
    """
    some = select(ItemEmbedding.item_id).where(
        ItemEmbedding.dataset_id == dataset_id, ItemEmbedding.model == model
    )
    size = await db.scalar(select(func.count()).select_from(some.limit(_EXACT_BELOW).subquery()))
    if not size:
        raise Problem(
            409, "not_indexed", "This dataset has no search index for the current model. Index it"
        )
    if among:
        distance = ItemEmbedding.embedding.cosine_distance(cast(literal(vector, Text), HALFVEC))
        matches = select(Item.id).where(*conditions(dataset_id, among))
        ours = (
            some.add_columns(distance.label("distance"))
            .where(ItemEmbedding.item_id.in_(matches))
            .cte("ours")
            .prefix_with("MATERIALIZED", dialect="postgresql")
        )
        rows = await db.execute(select(ours).order_by(ours.c.distance, ours.c.item_id).limit(limit))
        return [(row.item_id, max(0.0, 1 - row.distance)) for row in rows]
    query = {"dataset_id": dataset_id, "model": model, "vector": vector, "limit": limit}
    if size >= _EXACT_BELOW:
        found = await _through_index(db, query)
        if len(found) == limit:
            return found
    # MATERIALIZED keeps the planner from walking the index of everybody's vectors.
    rows = await db.execute(
        text("""
            WITH ours AS MATERIALIZED (
                SELECT item_id, embedding <=> CAST(:vector AS halfvec) AS distance
                FROM item_embeddings WHERE dataset_id = :dataset_id AND model = :model
            )
            SELECT item_id, distance FROM ours ORDER BY distance, item_id LIMIT :limit
        """),
        query,
    )
    return [(row.item_id, max(0.0, 1 - row.distance)) for row in rows]


async def _through_index(db: AsyncSession, query: dict[str, Any]) -> list[tuple[uuid.UUID, float]]:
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
    rows = await db.execute(
        text("""
            WITH walked AS MATERIALIZED (
                SELECT item_id, embedding <=> CAST(:vector AS halfvec) AS distance
                FROM item_embeddings WHERE dataset_id = :dataset_id AND model = :model
                ORDER BY embedding <=> CAST(:vector AS halfvec) LIMIT 4 * :limit
            )
            SELECT item_id, distance FROM walked ORDER BY distance, item_id LIMIT :limit
        """),
        query,
    )
    return [(row.item_id, max(0.0, 1 - row.distance)) for row in rows]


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
