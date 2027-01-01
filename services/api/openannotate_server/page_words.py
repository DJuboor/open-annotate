"""The words of scanned pages with their places, as the text recognition of a model found them.

With them a scan is labeled like a PDF that has its text with it: boxes close in on words and take
what is written in them, and searching finds the document. They are found when a scan is added while
a model server is connected, and for a single page when somebody asks for them in the editor.

The words of an item are in one JSON file (words_key): for each page that was read, by its number
from 0, a list of words in the order of reading. A word is [x, y, width, height, text, joined, turn]
in points. Joined, it follows the word before it without a space, as all do in Chinese. Turn is the
way it runs: 0 to the right, 1 down, 2 to the left and 3 up.
"""

import json
import uuid
from typing import Any

import httpx
import obstore
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import net
from openannotate_server.assist import capabilities_of, item_ref, page_of
from openannotate_server.db import session
from openannotate_server.labels import Modality
from openannotate_server.models import (
    Dataset,
    Item,
    ItemState,
    ModelConnection,
    StorageConnection,
)
from openannotate_server.protocol import PredictedLabel
from openannotate_server.queue import Running, handler
from openannotate_server.storage import delete_files, own, store_file, upload_key

FIND = "items.find_words"  # media/__init__.py asks for it
Word = tuple[float, float, float, float, str, bool, int]
_MOST_FOUND = 200_000  # characters that searching finds, as in media/documents.py
_SECONDS = 300


async def model_for(db: AsyncSession, org_id: uuid.UUID) -> ModelConnection | None:
    """Return a connected model that recognizes text on pages."""
    models = await db.scalars(
        select(ModelConnection)
        .where(ModelConnection.org_id == org_id, ModelConnection.kind == "http")
        .order_by(ModelConnection.id)
    )
    return next(
        (
            model
            for model in models
            for c in capabilities_of(model)
            if c.task == "ocr" and Modality.DOCUMENT in c.modalities
        ),
        None,
    )


async def find(
    http: httpx.AsyncClient,
    model: ModelConnection,
    item: Item,
    connection: StorageConnection | None,
    page: int,
) -> list[Word]:
    """Ask a model for the words of a page.

    Raises:
        ModelError: If it gave no usable answer.
    """
    reference = await item_ref(item, connection, model.url)
    return [_word(label) for label in await page_of(http, model, reference, page)]


def _word(label: PredictedLabel) -> Word:
    place, about = label.data, label.attributes
    return (
        *(float(place[side]) for side in ("x", "y", "w", "h")),
        str(about.get("text", "")),
        bool(about.get("joined")),
        int(about.get("turn", 0)),
    )  # type: ignore[return-value]


async def of(item: Item) -> dict[str, list[Word]]:
    """Return the words of an item that were found before, by the number of their page."""
    if not item.words_key:
        return {}
    found = await obstore.get_async(own().store, item.words_key)
    return json.loads(bytes(await found.bytes_async()))


async def keep(item: Item, pages: dict[str, list[Word]], *, is_all: bool = False) -> None:
    """Keep the words of some pages next to those that are there, unless the file was replaced.

    With all pages, searching finds the item by them as well.
    """
    async with session() as db:
        now = await db.get(Item, item.id, with_for_update=True)
        if now is None or now.uri != item.uri or now.checksum != item.checksum:
            return
        old = now.words_key
        words = json.dumps(await of(now) | pages, ensure_ascii=False, separators=(",", ":"))
        now.words_key = upload_key(now.org_id, now.dataset_id, filename="words.json")
        await store_file(now.words_key, words.encode(), "application/json")
        if is_all:
            found = (word[4] for page in pages.values() for word in page)
            now.file_text = " ".join(found)[:_MOST_FOUND] or None
        await db.commit()
    if old:
        await delete_files([old])


@handler(FIND, is_long=True)
async def find_words(job: Running) -> dict[str, Any]:
    """Find the words of scans. Those that have them are skipped, so that it can start again."""
    ids = [uuid.UUID(i) for i in job.payload["item_ids"]]
    async with session() as db:
        rows = await db.execute(
            select(Item, StorageConnection)
            .join(Dataset, Dataset.id == Item.dataset_id)
            .outerjoin(StorageConnection, StorageConnection.id == Dataset.connection_id)
            .where(Item.id.in_(ids), Item.state == ItemState.READY, Item.words_key.is_(None))
            .order_by(Item.id)
        )
        waiting = [(row.Item, row.StorageConnection) for row in rows]
        model = await model_for(db, waiting[0][0].org_id) if waiting else None
    if model is None:
        return {"found": 0}
    count, done = sum(item.page_count or 1 for item, _ in waiting), 0
    async with net.client(seconds=_SECONDS) as http:
        for item, connection in waiting:
            pages = {}
            for page in range(item.page_count or 1):
                await job.progress(done / count, f"{done:,} of {count:,} pages")
                pages[str(page)] = await find(http, model, item, connection, page)
                done += 1
            await keep(item, pages, is_all=True)
    return {"found": len(waiting)}
