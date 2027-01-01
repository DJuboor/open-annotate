"""Reading the vectors of many items at once, as rows of one array."""

import uuid
from collections.abc import Awaitable, Callable, Mapping, Sequence
from typing import Any

import numpy as np
from numpy.typing import NDArray
from sqlalchemy import ARRAY, UUID, cast, exists, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.alike import Way
from openannotate_server.models import Item, ItemEmbedding
from openannotate_server.protocol import EMBEDDING_SIZE
from openannotate_server.search import Embedder, embeddable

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
_TOGETHER = 4000  # rows that are taken apart at once


async def copy(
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


def unit(rows: NDArray[Any]) -> NDArray[np.float32]:
    """Return the vectors in some rows, each of length one, as the search compares them."""
    vectors = rows["vector"].astype(np.float32)
    return vectors / np.maximum(np.linalg.norm(vectors, axis=1, keepdims=True), 1e-9)


def uuids(ids: NDArray[np.bytes_]) -> list[uuid.UUID]:
    """Return ids as other modules use them. On its own, numpy cuts zeros off the end of one."""
    packed = ids.tobytes()
    return [uuid.UUID(bytes=packed[n : n + 16]) for n in range(0, len(packed), 16)]


async def vectors_of(
    db: AsyncSession, item_ids: Sequence[uuid.UUID], made_by: Mapping[str, str]
) -> tuple[NDArray[np.float32], NDArray[np.bool_]]:
    """Return what some items are like, in one way or in several.

    Args:
        db: The session.
        item_ids: The items.
        made_by: The model whose vectors are wanted, for each way.

    Returns:
        A row for each item with its vectors next to each other, and zeros where there is nothing
        of this kind in it; and which items were read in every way in which they can be compared.
    """
    row_of = {item_id: i for i, item_id in enumerate(item_ids)}
    vectors = np.zeros((len(item_ids), EMBEDDING_SIZE * len(made_by)), np.float32)
    read, left = set[uuid.UUID](), set[uuid.UUID]()
    for n, (way, model) in enumerate(made_by.items()):
        columns = slice(n * EMBEDDING_SIZE, (n + 1) * EMBEDDING_SIZE)

        async def take(rows: NDArray[Any], columns: slice = columns) -> None:
            vectors[[row_of[i] for i in uuids(rows["id"])], columns] = unit(rows)

        wanted = """
            SELECT item_id, embedding FROM item_embeddings
            WHERE item_id = ANY($1::uuid[]) AND way = $2 AND model = $3 AND embedding IS NOT NULL
        """
        await copy(db, wanted, list(item_ids), way, model, take=take)
        is_read = exists().where(
            ItemEmbedding.item_id == Item.id,
            ItemEmbedding.way == way,
            ItemEmbedding.model == model,
        )
        # As one array, because a query takes only 32,767 values.
        these = Item.id == func.any(cast(list(item_ids), ARRAY(UUID)))
        can = select(Item.id, is_read).where(these, or_(is_read, embeddable(Embedder(Way(way)))))
        for item_id, has_one in await db.execute(can):
            (read if has_one else left).add(item_id)
    return vectors, np.array([i in read and i not in left for i in item_ids], bool)
