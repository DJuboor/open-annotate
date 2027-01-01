"""The model that is always there: it finds everyday things in pictures and videos by itself.

It is listed wherever connected models are, as one of the kind KIND, without a row in the database.
assist.py asks it like any other model. A video takes longer than anybody waits for an answer, so
the editor starts a job for it (FIND), and everybody who asks for the same gets the same job.
"""

import asyncio
import tempfile
import time
import uuid
from collections import deque
from collections.abc import Awaitable, Callable, Mapping
from contextlib import aclosing
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageOps
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import cutout
from openannotate_server.alike.running import AT_ONCE, each
from openannotate_server.db import session
from openannotate_server.finding import detector, names, tracks
from openannotate_server.labels import Kind, LabelSchema, Modality
from openannotate_server.media.ffmpeg import every_few_frames
from openannotate_server.media.files import Source, Unreachable, Unreadable
from openannotate_server.models import (
    Dataset,
    Item,
    Job,
    JobState,
    ModelConnection,
    StorageConnection,
    Task,
)
from openannotate_server.protocol import Capability, PredictedLabel
from openannotate_server.queue import Permanent, Running, Temporary, enqueue, handler
from openannotate_server.storage import UPLOADS

ID = uuid.UUID("00000000-0000-0000-0000-000000000365")
KIND = "built-in"
NAME = "Built-in finder"
MODALITIES = (Modality.IMAGE, Modality.VIDEO)
FIND = "task.find"

_LOOKS = 10  # a second of video
# Seconds of a processor for each look, while a project has no video that says more.
_LOOK_TAKES = 0.1

Tell = Callable[[float], Awaitable[None]]


def model() -> ModelConnection | None:
    """Return it in the form of a connected model, or None when its file is not installed."""
    if not detector.is_installed():
        return None
    able = {"kinds": [Kind.BBOX], "model": "D-FINE small, Objects365", "license": "Apache-2.0"}
    capabilities = [
        Capability(task="detect", modalities=[Modality.IMAGE], **able),
        Capability(task="track", modalities=[Modality.VIDEO], **able),
    ]
    now = datetime.now(UTC)
    config = {
        "capabilities": [c.model_dump(mode="json") for c in capabilities],
        "checked_at": now.isoformat(),
    }
    return ModelConnection(id=ID, name=NAME, kind=KIND, url="", config=config, created_at=now)


def knows(name: str) -> bool:
    """Return whether it knows what somebody calls by this name."""
    return bool(names.match(name))


def classes_for(schema: LabelSchema) -> dict[str, str]:
    """Return the names of the classes that it can look for, by id: those marked with boxes."""
    boxed = {c.id: ", ".join(c.words) or c.name for c in schema.classes if Kind.BBOX in c.kinds}
    found = set(names.plan(boxed).values())
    return {id_: name for id_, name in boxed.items() if id_ in found}


def _source(item: Item, connection: StorageConnection | None) -> Source:
    """Return the file of an item, or the copy that was made for the editor."""
    return Source(UPLOADS + item.view_key if item.view_key else item.uri or "", connection)


# --- Pictures ----------------------------------------------------------------------------


def _squeezed(path: Path) -> detector.Pixels:
    """Return a picture as browsers show it, in the square that the model looks at."""
    size = (detector.SIDE, detector.SIDE)
    try:
        with Image.open(path) as picture:
            picture.draft("RGB", (2 * size[0], 2 * size[1]))  # decodes large JPEGs faster
            upright = ImageOps.exif_transpose(picture).convert("RGB")
            return np.asarray(upright.resize(size, Image.Resampling.BILINEAR))
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as exc:
        raise Unreadable("This picture cannot be read") from exc


async def in_picture(
    item: Item,
    connection: StorageConnection | None,
    classes: Mapping[str, str],
    least: float,
    *,
    soon: bool = False,
) -> list[PredictedLabel]:
    """Find everything of some classes in a picture.

    Args:
        item: The picture. Of a very large one the whole is looked at, much smaller.
        connection: The bucket of its dataset.
        classes: Their names by id.
        least: How sure it has to be, from 0 to 1.
        soon: Whether somebody waits for it, who should not be behind thousands of items.

    Raises:
        Unreadable: If its file cannot be read, whenever one tries.
        Unreachable: If it could not be fetched right now.
    """
    if item.levels_key:
        whole = (0, 0, item.width or 1, item.height or 1)
        async with cutout.cut(item, whole) as shown:
            labels = await in_picture(shown.item, None, classes, least, soon=soon)
            return [shown.on_whole(label) for label in labels]
    wanted = names.plan(classes)

    def find(path: Path) -> detector.Boxes:
        return detector.look(_squeezed(path), least, wanted)

    with tempfile.TemporaryDirectory(prefix="oa-find-", ignore_cleanup_errors=True) as folder:
        path = await _source(item, connection).on_disk(Path(folder))
        [seen] = await each(find, [path], soon)
    size = np.array([item.width, item.height] * 2)
    return [
        PredictedLabel(
            class_id=wanted[int(thing)],
            kind=Kind.BBOX,
            data=dict(zip("xywh", box.round(1).tolist(), strict=True)),
            confidence=float(score),
        )
        for box, score, thing in zip(seen.boxes * size, seen.scores, seen.classes, strict=True)
        if box[2:].min() >= 1
    ]


# --- Videos ------------------------------------------------------------------------------


def _step(item: Item) -> int:
    return max(1, round((item.fps or _LOOKS) / _LOOKS))


async def in_video(
    item: Item,
    connection: StorageConnection | None,
    classes: Mapping[str, str],
    tell: Tell | None = None,
) -> list[PredictedLabel]:
    """Find everything of some classes in a video, and follow it.

    Several frames are looked at at the same time, each by one thread, next to whatever else the
    models of this server do. Only those few are in memory.

    Args:
        item: The video.
        connection: The bucket of its dataset.
        classes: Their names by id.
        tell: Called after each look with how much is done, from 0 to 1.

    Raises:
        Unreadable: If its file cannot be read, whenever one tries.
        Unreachable: If it could not be fetched right now.
    """
    assert item.fps and item.frame_count
    wanted = names.plan(classes)
    ids = list(classes)
    step, size = _step(item), np.array([item.width, item.height] * 2)
    follower = tracks.Follower(item.fps)
    looking: deque[asyncio.Task[list[detector.Boxes]]] = deque()
    looks = 0

    def look(pixels: detector.Pixels) -> detector.Boxes:
        return detector.look(pixels, tracks.UNSURE, wanted)

    async def take() -> None:
        nonlocal looks
        [seen] = await looking.popleft()
        seen.boxes *= size
        seen.classes = np.array([ids.index(wanted[int(c)]) for c in seen.classes], np.int64)
        follower.add(looks * step, seen)
        looks += 1
        if tell:
            await tell(min(looks * step / item.frame_count, 1))

    try:
        async with (
            _source(item, connection).address() as address,
            aclosing(every_few_frames(address, step, detector.SIDE, item.media_type)) as frames,
        ):
            async for pixels in frames:
                looking.append(asyncio.create_task(each(look, [pixels])))
                if len(looking) > AT_ONCE:
                    await take()
            while looking:
                await take()
    finally:
        for one in looking:
            one.cancel()
    return [
        PredictedLabel(
            class_id=ids[found.kind()],
            kind=Kind.BBOX,
            data=tracks.to_track(found, item.fps, step, item.frame_count - 1, size),
            confidence=round(found.sure(), 3),
        )
        for found in await asyncio.to_thread(follower.finish)
    ]


# --- The job behind the button -----------------------------------------------------------


def _asked(item: Item, classes: Mapping[str, str]) -> dict[str, Any]:
    """Return what a job is asked for. The same for two people means that one job is enough."""
    return {"item_id": str(item.id), "classes": dict(classes), "model": detector.ID}


async def job_of(
    db: AsyncSession, project_id: uuid.UUID, item: Item, classes: Mapping[str, str]
) -> Job | None:
    """Return the last job that looked for these classes in a video."""
    query = select(Job).where(
        Job.project_id == project_id, Job.kind == FIND, Job.payload == _asked(item, classes)
    )
    return await db.scalar(query.order_by(Job.id.desc()).limit(1))


async def start(db: AsyncSession, task: Task, item: Item, classes: Mapping[str, str]) -> Job:
    """Return the job that looks for these classes in a video, or has done so. The caller commits.

    It belongs to nobody, because its tracks are for everybody who works on this video.
    """
    # Two requests at once wait for each other here, so only one of them starts a job.
    await db.execute(select(func.pg_advisory_xact_lock(func.hashtext(f"find {item.id}"))))
    job = await job_of(db, task.project_id, item, classes)
    if job and job.state not in (JobState.FAILED, JobState.CANCELLED):
        return job
    scope = {"org_id": item.org_id, "project_id": task.project_id}
    job = enqueue(db, FIND, _asked(item, classes), **scope, priority=5)  # somebody waits
    await db.flush()
    await db.refresh(job)
    return job


async def seconds_for(db: AsyncSession, project_id: uuid.UUID, item: Item) -> float:
    """Return about how long a video takes, by how long the last one of the project took."""
    query = select(Job.result).where(
        Job.project_id == project_id, Job.kind == FIND, Job.state == JobState.SUCCEEDED
    )
    last = await db.scalar(query.order_by(Job.id.desc()).limit(1))
    a_look = last["seconds"] / max(last["looks"], 1) if last else _LOOK_TAKES / AT_ONCE
    return _looks_at(item) * a_look


def _looks_at(item: Item) -> int:
    return -(-(item.frame_count or 0) // _step(item))


@handler(FIND, is_long=True)
async def find(job: Running) -> dict[str, Any]:
    """Look for some classes in a video. The result has the tracks."""
    async with session() as db:
        row = await db.execute(
            select(Item, StorageConnection)
            .join(Dataset, Dataset.id == Item.dataset_id)
            .outerjoin(StorageConnection, StorageConnection.id == Dataset.connection_id)
            .where(Item.id == uuid.UUID(job.payload["item_id"]))
        )
        found = row.one_or_none()
    if found is None:
        raise Permanent("This video was deleted")
    item, connection = found
    began = told = time.monotonic()

    async def tell(share: float) -> None:
        nonlocal told
        if time.monotonic() - told >= 1:
            told = time.monotonic()
            await job.progress(share)

    try:
        labels = await in_video(item, connection, job.payload["classes"], tell)
    except Unreadable as exc:
        raise Permanent(str(exc)) from exc
    except Unreachable as exc:
        raise Temporary(str(exc)) from exc
    return {
        "labels": [label.model_dump(mode="json") for label in labels],
        "seconds": round(time.monotonic() - began, 2),
        "looks": _looks_at(item),
    }
