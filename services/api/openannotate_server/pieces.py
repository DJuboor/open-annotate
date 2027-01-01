"""Cutting very large pictures of a project into pieces that are items of their own.

A mosaic is one item, so one person labels it. Cut into pieces, several people share it, its
progress and reviews count, and a model learns from pictures of a usual size. Nothing else has to
know about pieces: each is a file beside the original in the same dataset, with a task of its own.

The files are made first, which can take minutes. Then all else changes in one transaction: the
pieces become items and tasks, get their part of the labels, and the picture leaves the project. A
job that runs again finds either nothing changed, and writes the same files again, or no picture.

A piece is named after its picture, its row and column, and its size. So a picture that two projects
cut in the same way has its pieces only once. Its metadata has two values of its own:

    cut_from    the key of the picture
    cut_at      the column and the row of the picture at which the piece begins
"""

import asyncio
import tempfile
import uuid
from bisect import bisect_left, bisect_right
from collections import defaultdict
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from itertools import pairwise
from pathlib import Path, PurePosixPath
from typing import Any, Literal

from pydantic import Field
from sqlalchemy import Integer, Select, case, cast, func, or_, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import geometry, reports, work
from openannotate_server.batches import TasksChosen, conditions, open_project, resolve, unpack
from openannotate_server.checks import SchemaChecker
from openannotate_server.datasets import clean_later
from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.ground import ground_of
from openannotate_server.items import ItemIn, add_items, connection_of, count_tasks_in
from openannotate_server.label_imports import Importer, NewLabel, Problems
from openannotate_server.labels import Kind, Modality
from openannotate_server.media.files import Source, Unreadable
from openannotate_server.media.images import open_upright
from openannotate_server.media.windows import Columns
from openannotate_server.models import (
    Annotation,
    Assignment,
    Batch,
    Dataset,
    Item,
    ItemState,
    Job,
    Project,
    Stage,
    StorageConnection,
    Task,
    TaskState,
    User,
    new_id,
)
from openannotate_server.progress import count_again
from openannotate_server.queue import Running, enqueue, handler
from openannotate_server.schemas import Out
from openannotate_server.storage import UPLOADS, store_file

CUT = "pictures.cut"
SIDES = (1024, 2048, 4096)
_LARGE_SIDE = 5000  # from here on a picture is much for one person
_MOST_LISTED = 100
_AT_ONCE = 3  # pieces that are packed at the same time
_LABELS_TOGETHER = 500  # pieces whose labels are written with one statement


class Cut(TasksChosen):
    """Pictures of a project to cut, by task or by filter."""

    side: Literal[1024, 2048, 4096] = Field(
        2048,
        description="About how many pixels a side of a piece has. All pieces of a picture are "
        "equally large, so each side is divided by this and rounded",
    )


class CutInto(Out):
    """What comes of cutting pictures with one size."""

    side: int
    pictures: int = Field(description="Those that are larger than one piece")
    pieces: int
    width: int | None = Field(description="Of each piece, when all are equally large")
    height: int | None


class CutChoices(Out):
    """What cutting pictures would make."""

    sizes: list[CutInto]
    large: list[uuid.UUID] = Field(
        description="The tasks among them with a picture so large that one person has much to do, "
        "and that is no piece itself. At most 100"
    )


# --- What can be cut ---------------------------------------------------------------------


def _parts(length: Any, side: int) -> Any:
    """Return into how many parts a side is cut, for a number and for a column alike."""
    return (2 * length + side) // (2 * side)


def edges(length: int, side: int) -> list[int]:
    """Return where the pieces along a side begin, and where the last one ends."""
    count = max(_parts(length, side), 1)
    return [length * n // count for n in range(count + 1)]


def _pictures(project_id: uuid.UUID, chosen: TasksChosen) -> Select[Any]:
    is_ready = (Item.modality == Modality.IMAGE, Item.state == ItemState.READY)
    query = select(Task.id).join(Item, Item.id == Task.item_id)
    return query.where(*conditions(project_id, chosen), *is_ready, Item.width.is_not(None))


def _counted(side: int) -> tuple[Any, Any]:
    across, down = (
        func.greatest(cast(func.div(2 * x + side, 2 * side), Integer), 1)
        for x in (Item.width, Item.height)
    )
    return across, down


async def choices(db: AsyncSession, project_id: uuid.UUID, chosen: TasksChosen) -> CutChoices:
    """Return how many pieces the chosen pictures make with each size."""
    pictures = _pictures(project_id, chosen)
    sizes = []
    for side in SIDES:
        across, down = _counted(side)
        size = [func.div(Item.width, across), func.div(Item.height, down)]
        ends = [cast(end(n), Integer) for n in size for end in (func.min, func.max)]
        found = await db.execute(
            pictures.with_only_columns(
                func.count(), cast(func.coalesce(func.sum(across * down), 0), Integer), *ends
            ).where(across * down > 1)
        )
        count, pieces, width, widest, height, highest = found.one()
        is_same = width == widest and height == highest
        sizes.append(
            CutInto(
                side=side,
                pictures=count,
                pieces=pieces,
                width=width if is_same else None,
                height=height if is_same else None,
            )
        )
    is_large = or_(
        func.greatest(Item.width, Item.height) >= _LARGE_SIDE, Item.levels_key.is_not(None)
    )
    is_whole = ~func.jsonb_exists(Item.meta, "cut_from")
    large = await db.scalars(pictures.where(is_large, is_whole).limit(_MOST_LISTED))
    return CutChoices(sizes=sizes, large=list(large))


async def _in_the_way(
    db: AsyncSession, tasks: Select[Any], user_id: uuid.UUID | None
) -> str | None:
    """Return a sentence about the first of some pictures that cannot be cut now, and why.

    What the person who asks has open is not in the way: their labels go along.
    """
    holds = Assignment.state.in_(work.OPEN) & Assignment.user_id.is_distinct_from(user_id)
    name = (
        select(User.name)
        .join(Assignment, Assignment.user_id == User.id)
        .where(Assignment.task_id == Task.id, holds)
        .limit(1)
        .scalar_subquery()
    )
    is_gold = Task.gold.is_not(None)
    is_reviewed = Task.state == TaskState.REVIEW
    query = tasks.with_only_columns(Item.key, name, is_gold, is_reviewed)
    is_blocked = or_(is_gold, is_reviewed, name.is_not(None))
    row = (await db.execute(query.where(is_blocked).order_by(Task.id).limit(1))).one_or_none()
    if row is None:
        return None
    key, who, gold, _ = row
    if gold:
        return f"“{key}” is a known answer that people are measured with, so it stays whole"
    if who:
        return f"{who} has “{key}” open or was given it. Wait until {who} is done, or take it back"
    return f"“{key}” waits for a reviewer. Cut it when the review is done"


async def start(db: AsyncSession, project: Project, cut: Cut, user_id: uuid.UUID) -> Job:
    """Have pictures cut into pieces. The caller commits.

    Raises:
        Problem: 409 when somebody works on one of them, 422 when none is large enough.
    """
    across, down = _counted(cut.side)
    pictures = _pictures(project.id, cut).where(across * down > 1)
    if await db.scalar(select(~pictures.exists())):
        raise Problem(422, "nothing_to_cut", "These pictures are no larger than a piece would be")
    if reason := await _in_the_way(db, pictures, user_id):
        raise Problem(409, "in_use", reason)
    return enqueue(
        db,
        CUT,
        {"cut": cut.model_dump(mode="json")},
        org_id=project.org_id,
        project_id=project.id,
        created_by=user_id,
        priority=5,
    )


# --- Cutting -----------------------------------------------------------------------------


@dataclass
class _Piece:
    """A part of a picture that becomes one of its own."""

    name: str  # its key, without the ending
    left: int
    top: int
    width: int
    height: int
    uri: str = ""  # once it is stored
    key: str = ""


class _Busy(Exception):
    """The picture stays whole. The message says why."""


@handler(CUT)
async def cut_pictures(job: Running) -> dict[str, Any]:
    """Cut the chosen pictures one after the other. Those that are cut already are not found."""
    cut = Cut.model_validate(job.payload["cut"])
    async with session() as db:
        project = await open_project(db, job.project_id)
    across, down = _counted(cut.side)
    query = _pictures(project.id, cut).where(across * down > 1)
    ids = unpack(await resolve(query.order_by(Task.id)))
    made, left = 0, []
    for n, task_id in enumerate(ids):
        try:
            made += await _cut_one(job, task_id, cut.side, n, len(ids))
        except _Busy as exc:
            left.append(str(exc))
    await reports.outdate(project.id, "first_pass")
    return {"pictures": len(ids) - len(left), "pieces": made, "left": left[:_MOST_LISTED]}


async def _cut_one(job: Running, task_id: uuid.UUID, side: int, n: int, total: int) -> int:
    async with session() as db:
        found = await db.execute(
            select(Item, Dataset)
            .join(Task, Task.item_id == Item.id)
            .join(Dataset, Dataset.id == Item.dataset_id)
            .where(Task.id == task_id)
        )
        row = found.one_or_none()
        if row is None:
            return 0
        item, dataset = row
        assert item.uri and item.width and item.height
        connection = await connection_of(db, dataset)
        pieces = _pieces_of(item, side)
        names = [p.name + end for p in pieces for end in (".png", ".jpg")]
        there = await db.scalars(
            select(Item.key).where(Item.dataset_id == dataset.id, Item.key.in_(names))
        )
        keys = {PurePosixPath(key).with_suffix("").as_posix(): key for key in there}
        for piece in pieces:
            piece.key = keys.get(piece.name, "")
        # The same place each time, so that a second run writes over the files of the first.
        folder = f"{item.org_id}/{dataset.id}/{task_id.hex}-{side}"
        clean_later(db, item.org_id, folder)  # where this ends before they are items
        await db.commit()

    async def tell(done: int) -> None:
        of = f" of picture {n + 1:,} of {total:,}" if total > 1 else ""
        share = (n + done / len(pieces)) / total
        await job.progress(share, f"{done:,} of {len(pieces):,} pieces{of}")

    await tell(0)
    if missing := [p for p in pieces if not p.key]:
        try:
            await _store(item, connection, missing, folder, tell)
        except Unreadable as exc:
            raise _Busy(f"“{item.key}” could not be cut. {exc}") from exc
    async with session() as db:
        await _replace(db, job, task_id, item, pieces)
        await db.commit()
    return len(pieces)


def _pieces_of(item: Item, side: int) -> list[_Piece]:
    assert item.width and item.height
    rows, columns = edges(item.height, side), edges(item.width, side)
    size = f"{item.width // (len(columns) - 1)}x{item.height // (len(rows) - 1)}"
    path = PurePosixPath(item.key)
    down, across = len(str(len(rows) - 1)), len(str(len(columns) - 1))
    return [
        _Piece(
            path.with_name(f"{path.stem}_r{r:0{down}}_c{c:0{across}}_{size}").as_posix(),
            *(left, top, right - left, bottom - top),
        )
        for r, (top, bottom) in enumerate(pairwise(rows), 1)
        for c, (left, right) in enumerate(pairwise(columns), 1)
    ]


async def _store(
    item: Item,
    connection: StorageConnection | None,
    pieces: Sequence[_Piece],
    folder: str,
    tell: Callable[[int], Awaitable[None]],
) -> None:
    """Write the files of the pieces, reading only a part of the picture at a time."""
    rows: dict[tuple[int, int], list[_Piece]] = defaultdict(list)
    for piece in pieces:
        rows[piece.top, piece.height].append(piece)
    with tempfile.TemporaryDirectory(prefix="oa-pieces-", ignore_cleanup_errors=True) as made:
        place = Path(made)
        path = await Source(item.uri or "", connection).on_disk(place)
        picture = await asyncio.to_thread(open_upright, path, item.media_type, place)
        at_once, done = asyncio.Semaphore(_AT_ONCE), 0

        async def store(piece: _Piece, columns: Columns) -> None:
            nonlocal done
            async with at_once:
                file = await asyncio.to_thread(_save, columns, piece, place, picture.is_lossy)
                key = f"{folder}/{file.name}"
                await store_file(key, file, "image/png" if file.suffix == ".png" else "image/jpeg")
                file.unlink()
                piece.uri, piece.key = UPLOADS + key, piece.name + file.suffix
                done += 1
                await tell(done)

        try:
            if (picture.width, picture.height) != (item.width, item.height):
                raise Unreadable("The file has changed since it was added. Add it again")
            for (top, height), across in rows.items():
                columns = await asyncio.to_thread(picture.rows, top, top + height)
                tasks = [asyncio.create_task(store(piece, columns)) for piece in across]
                try:
                    await asyncio.gather(*tasks)
                finally:
                    for task in tasks:
                        task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
        finally:
            picture.close()


def _save(columns: Columns, piece: _Piece, folder: Path, is_lossy: bool) -> Path:
    """Save a piece without a loss, or as a very good JPEG where the picture had one already."""
    pixels = columns(piece.left, piece.left + piece.width)
    path = folder / f"{piece.top}-{piece.left}"
    if is_lossy and pixels.mode != "RGBA":
        path = path.with_suffix(".jpg")
        pixels.save(path, quality=95, subsampling=0)
    else:
        path = path.with_suffix(".png")
        pixels.save(path, compress_level=3)
    return path


def _metadata_of(item: Item, piece: _Piece) -> dict[str, Any]:
    """Return what is known of the picture, for the place of a piece."""
    found = item.meta | {"cut_from": item.key, "cut_at": [piece.left, piece.top]}
    if ground_of(item.meta):
        a, b, c, d, e, f = item.meta["transform"]
        x, y = piece.left, piece.top
        found["transform"] = [a, b, c + a * x + b * y, d, e, f + d * x + e * y]
    return found


async def _replace(
    db: AsyncSession, job: Running, task_id: uuid.UUID, item: Item, pieces: Sequence[_Piece]
) -> None:
    """Put the pieces in the place of the picture. The caller commits.

    Raises:
        _Busy: If somebody opened the picture in the meantime.
    """
    project = await open_project(db, job.project_id)
    tasks = await work.lock_tasks(db, [task_id])
    if not tasks:
        return
    [task] = tasks
    here = select(Task.id).join(Item, Item.id == Task.item_id).where(Task.id == task_id)
    if reason := await _in_the_way(db, here, job.created_by):
        raise _Busy(reason)
    dataset = await db.get_one(Dataset, item.dataset_id)
    rows = [
        ItemIn(key=p.key, uri=p.uri, metadata=_metadata_of(item, p), tags=item.tags)
        for p in pieces
        if p.uri
    ]
    if rows:
        added = await add_items(db, dataset, rows)
        assert not added.errors, added.errors[0]
    keys = {p.key: p for p in pieces}
    query = select(Item.key, Item.id).where(Item.dataset_id == dataset.id, Item.key.in_(keys))
    ids = {keys[key].name: item_id for key, item_id in await db.execute(query)}
    source, labels = await _labels_to_share(db, task)
    checker = await work.checker_for(db, project)
    shares = await asyncio.to_thread(share_out, labels, pieces, checker)
    given = {ids[p.name]: shares[n] for n, p in enumerate(pieces)}
    # A piece that is in the project already keeps the task and the labels that it has.
    new = await db.execute(
        text("""
            INSERT INTO tasks (
                id, project_id, item_id, batch_id, priority, labels_wanted, open_slots
            )
            SELECT new.id, :project_id, new.item_id, :batch_id, :priority, :wanted, :wanted
            FROM unnest(CAST(:ids AS uuid[]), CAST(:item_ids AS uuid[])) AS new (id, item_id)
            ON CONFLICT (project_id, item_id) DO NOTHING RETURNING id, item_id
        """),
        {
            "project_id": project.id,
            "batch_id": task.batch_id,
            "priority": task.priority,
            "wanted": work.workflow_of(project).labels_per_item,
            "ids": [new_id() for _ in given],
            "item_ids": list(given),
        },
    )
    by_task = {made: given[item_id] for made, item_id in new}
    if source:
        is_done = task.state == TaskState.DONE
        await _give(db, project, job, item.key, source, by_task, is_done=is_done)
    await count_tasks_in(db, project.id, dataset.id, len(by_task) - 1)
    if task.batch_id:
        more = Batch.task_count + len(by_task) - 1
        await db.execute(update(Batch).where(Batch.id == task.batch_id).values(task_count=more))
    await work.remove(db, [task_id])
    await count_again(db, project.id)


# --- Labels ------------------------------------------------------------------------------


async def _labels_to_share(
    db: AsyncSession, task: Task
) -> tuple[Assignment | None, list[Annotation]]:
    """Return the final labels of a picture, or else the last ones: of people, then suggested."""
    query = select(Assignment).where(Assignment.task_id == task.id)
    if task.state == TaskState.DONE:
        query = query.where(Assignment.id == task.final_assignment_id)
    else:
        by_people = (Assignment.stage != Stage.SUGGEST) & (Assignment.version > 0)
        query = query.where(or_(by_people, Assignment.stage == Stage.SUGGEST)).order_by(
            case((by_people, 0), else_=1), Assignment.updated_at.desc(), Assignment.id.desc()
        )
    source = await db.scalar(query.limit(1))
    return source, await work.labels_of(db, source) if source else []


async def _give(
    db: AsyncSession,
    project: Project,
    job: Running,
    key: str,
    source: Assignment,
    shares: dict[uuid.UUID, list[NewLabel]],
    *,
    is_done: bool,
) -> None:
    """Write the labels of the pieces: as finished work, or as what people start from."""
    is_suggested = source.stage == Stage.SUGGEST
    origin = source.origin if is_suggested and source.origin else f"Cut from {key}"
    importer = Importer(project.id, origin, job.created_by, Problems())
    task_ids = list(shares)
    for start in range(0, len(task_ids), _LABELS_TOGETHER):
        some = {i: shares[i] for i in task_ids[start : start + _LABELS_TOGETHER]}
        if is_done and not is_suggested:
            await importer.complete(db, some, {})
        else:
            await importer.suggest(db, some, {})
    if is_done and is_suggested:  # a model finished it, and still nobody has looked
        finals = {task_id: made for task_id, made in importer.seen.items() if made}
        await work.finish_with_model(db, project, finals, job.created_by)


def share_out(
    labels: Sequence[Annotation], pieces: Sequence[_Piece], checker: SchemaChecker
) -> list[list[NewLabel]]:
    """Return for each piece the labels that it shows a part of, cut at its edge.

    Answers are about the whole picture, so every piece gets them. A relation goes to the pieces
    that show both of its ends.
    """
    lefts, tops = (sorted({getattr(p, side) for p in pieces}) for side in ("left", "top"))
    at = {(p.left, p.top): n for n, p in enumerate(pieces)}
    found: list[list[NewLabel]] = [[] for _ in pieces]
    names: list[dict[str, uuid.UUID]] = [{} for _ in pieces]  # what a label is called there

    def add(n: int, label: Annotation, data: dict[str, Any]) -> None:
        names[n][str(label.id)] = made = new_id()
        about = (label.attributes, label.source, label.confidence, label.edited)
        found[n].append(NewLabel(made, label.class_id, Kind(label.kind), data, *about))

    for label in labels:
        if label.kind == Kind.RELATION:
            continue
        if label.kind == Kind.ANSWER:
            for n in range(len(pieces)):
                add(n, label, label.data)
            continue
        owner = checker.classes.get(label.class_id)
        x0, y0, x1, y1 = geometry.bounds_of(label.kind, label.data)
        cropped = geometry.cropped(label.data) if label.kind == Kind.MASK else None
        for top in _touched(tops, y0, y1):
            for left in _touched(lefts, x0, x1):
                n = at.get((left, top))
                if n is None:
                    continue
                data = _part_of(label, pieces[n], cropped)
                if data and owner and owner.beyond_edges and not cropped:
                    data = _moved(label, left, top)
                if data:
                    add(n, label, data)
    for label in labels:
        if label.kind == Kind.RELATION:
            for n, known in enumerate(names):
                ends = {end: known.get(label.data[end]) for end in ("source", "target")}
                if all(ends.values()):
                    add(n, label, label.data | {end: str(i) for end, i in ends.items()})
    return found


def _touched(starts: list[int], low: float, high: float) -> list[int]:
    """Return where the pieces begin that something from low to high lies in."""
    first = max(bisect_right(starts, low) - 1, 0)
    return starts[first : max(bisect_left(starts, high), first + 1)]


def _moved(label: Annotation, left: int, top: int) -> dict[str, Any]:
    """Return a flat shape in the pixels of a piece."""
    data = label.data
    if label.kind in (Kind.BBOX, Kind.TABLE):
        return data | {"x": data["x"] - left, "y": data["y"] - top}
    if label.kind == Kind.KEYPOINTS:
        points = {i: (x - left, y - top, *more) for i, (x, y, *more) in data["points"].items()}
        return data | {"points": points}
    if label.kind == Kind.POLYLINE:
        return data | {"points": [(x - left, y - top) for x, y in data["points"]]}
    return data | {"rings": [[(x - left, y - top) for x, y in ring] for ring in data["rings"]]}


def _part_of(label: Annotation, piece: _Piece, cropped: Any) -> dict[str, Any] | None:
    """Return the part of a label that a piece shows, in its pixels, or None."""
    width, height = piece.width, piece.height
    if cropped:
        bitmap, x, y = cropped
        x, y = x - piece.left, y - piece.top
        shown = bitmap[max(-y, 0) : max(height - y, 0), max(-x, 0) : max(width - x, 0)]
        if not shown.any():
            return None
        return geometry.placed(shown, max(x, 0), max(y, 0), (height, width))
    data = _moved(label, piece.left, piece.top)
    if label.kind == Kind.KEYPOINTS and not any(
        0 <= x <= width and 0 <= y <= height for x, y, *_ in data["points"].values()
    ):
        return None  # it lies around the piece
    if label.kind == Kind.TABLE or (label.kind == Kind.BBOX and data.get("r")):
        corners = geometry.corners(data)
        if not geometry.within(Kind.POLYGON, {"rings": [corners]}, width, height):
            return None
    return geometry.within(label.kind, data, width, height)
