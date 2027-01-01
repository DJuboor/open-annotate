"""Turning an item into its vector in one of the ways, with the models inside this server."""

import asyncio
import tempfile
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from pathlib import Path

import numpy as np
import obstore
from PIL import Image

from openannotate_server.alike import Way, embedder, shape, sound, speech, views, voice
from openannotate_server.alike.running import AT_ONCE, each, together
from openannotate_server.labels import Modality
from openannotate_server.media.drives import middle_scan
from openannotate_server.media.files import Source, Unreadable
from openannotate_server.media.series import channels_in
from openannotate_server.models import Item, StorageConnection
from openannotate_server.storage import UPLOADS, own

_LENGTH = 2000  # characters of a text; models that read one stop before
_PIECE, _PIECES = 1000, 8  # characters that are read together of a longer one, and how often

# The models that make the vectors of each way.
MADE_BY: dict[Way, str] = {
    Way.LOOK: embedder.MODEL,
    Way.WORDS: embedder.MODEL,
    Way.VOICE: voice.MODEL,
    Way.SOUND: sound.MODEL,
    Way.SHAPE: shape.MODEL,
}

# Sounds, videos and scans that are in memory at the same time.
_opened = asyncio.Semaphore(AT_ONCE + 1)


def is_installed(way: Way) -> bool:
    """Return whether the files of the model for a way are there."""
    if way == Way.VOICE:
        return voice.is_installed()
    if way == Way.SOUND:
        return sound.is_installed()
    return way == Way.SHAPE or embedder.is_installed()


# --- Words -------------------------------------------------------------------------------


def words_of(item: Item) -> str:
    """Return the text that stands for a text or chat."""
    content = item.content or {}
    if isinstance(content.get("text"), str):
        return content["text"][:_LENGTH].strip() or item.key
    said = [str(content["topic"])] if content.get("topic") else []
    for message in [*content.get("messages", []), *content.get("responses", [])]:
        if message.get("role") == "system":
            continue  # the same in every chat, so it says nothing about this one
        parts = message.get("content")
        parts = parts if isinstance(parts, list) else [{"text": parts}]
        said += [p["text"] for p in parts if isinstance(p, dict) and isinstance(p.get("text"), str)]
    return "\n".join(said)[:_LENGTH].strip() or item.key


def texts_of(item: Item) -> list[str]:
    """Return the texts that stand for an item: up to eight parts of what is in a PDF or is said.

    Nothing is returned for a recording in which nobody speaks.
    """
    if item.content is not None:
        return [words_of(item)]
    words = (item.file_text or "").strip()
    count = min(-(-len(words) // _PIECE), _PIECES)
    starts = np.linspace(0, max(len(words) - _PIECE, 0), count).astype(int)
    return [words[start : start + _PIECE] for start in starts]


# --- Files -------------------------------------------------------------------------------


async def thumbnail_of(item: Item) -> bytes:
    """Return the thumbnail of an item from storage, or nothing when it is gone."""
    try:
        found = await obstore.get_async(own().store, item.thumb_key or "")
        return bytes(await found.bytes_async())
    except FileNotFoundError:
        return b""


def _source(item: Item, connection: StorageConnection | None) -> Source:
    """Return the file of an item, or the copy that was made for the editor."""
    if item.view_key:
        return Source(UPLOADS + item.view_key, None)
    return Source(item.uri or "", connection)


@asynccontextmanager
async def _on_disk(item: Item) -> AsyncIterator[Path]:
    """Provide the copy of an item as a file."""
    with tempfile.TemporaryDirectory(prefix="oa-read-", ignore_cleanup_errors=True) as folder:
        yield await _source(item, None).on_disk(Path(folder))


def _in_parts(path: Path) -> list[Image.Image]:
    with Image.open(path) as picture:
        return views.parts(picture)


def _in_slices(path: Path) -> list[Image.Image]:
    return views.slices(path.read_bytes())


def _from_all_sides(path: Path) -> list[Image.Image]:
    with path.open("rb") as file:
        is_drive = file.read(4) == b"OADR"
    return views.sides(middle_scan(path) if is_drive else path.read_bytes())


_VIEWS: dict[str, Callable[[Path], list[Image.Image]]] = {
    Modality.IMAGE: _in_parts,
    Modality.VOLUME: _in_slices,
    Modality.POINTCLOUD: _from_all_sides,
}


async def _seen(
    item: Item, connection: StorageConnection | None, soon: bool
) -> list[Image.Image] | None:
    """Return several pictures of an item, None when its thumbnail shows it as well."""
    if item.modality == Modality.VIDEO:
        async with _source(item, connection).address() as address:
            seconds = (item.duration_ms or 0) / 1000
            return await views.frames(address, seconds, item.media_type) or None
    if item.modality == Modality.DOCUMENT or (
        item.modality == Modality.IMAGE and not item.levels_key
    ):
        return None
    async with _on_disk(item) as path:
        return (await each(_VIEWS[item.modality], [path], soon))[0]


def _shape_of(path: Path) -> np.ndarray | None:
    return shape.shape(channels_in(path))


# --- Vectors -----------------------------------------------------------------------------


async def written(item: Item, connection: StorageConnection | None, *, soon: bool = False) -> str:
    """Return what is said in a recording or a video, and nothing when nobody speaks.

    Raises:
        Unreadable: If its file cannot be read, whenever one tries.
        Unreachable: If it could not be fetched right now.
    """
    async with _opened, _source(item, connection).address() as address:
        return await speech.written(address, (item.duration_ms or 0) / 1000, item.media_type, soon)


async def vector_of(
    item: Item, way: Way, connection: StorageConnection | None, *, soon: bool = False
) -> np.ndarray | None:
    """Return the 768 numbers of an item, or None when there is nothing of this kind in it.

    Args:
        item: The item. For its words, with its file_text.
        way: How items are compared.
        connection: The bucket of its dataset.
        soon: Whether somebody waits for it, who should not be behind thousands of items.

    Raises:
        Unreadable: If its file cannot be read, whenever one tries.
        Unreachable: If it could not be fetched right now.
    """
    if way == Way.WORDS:
        texts = texts_of(item)
        read = await embedder.texts(texts, soon)
        return None if not read else read[0] if len(read) == 1 else together(read)
    if way == Way.LOOK:
        async with _opened:
            several = await _seen(item, connection, soon)
            if several:
                return await embedder.views(several, soon)
        [vector] = await embedder.pictures([await thumbnail_of(item)], soon)
        if vector is None:
            raise Unreadable("The model could not read it")
        return vector
    async with _opened:
        if way == Way.SHAPE:
            async with _on_disk(item) as path:
                return (await each(_shape_of, [path], soon))[0]
        hear = voice.recording if way == Way.VOICE else sound.recording
        async with _source(item, connection).address() as address:
            return await hear(address, (item.duration_ms or 0) / 1000, item.media_type, soon)
