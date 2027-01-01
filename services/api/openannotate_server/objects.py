"""Found objects one by one: everything a model suggested of one class, across all pictures.

To judge a box takes a person under two seconds, to open its picture many times that. So the
objects are looked at by themselves, as small pictures in a row.

    1. Every object that a model suggested in a picture nobody works on gets a row in
       found_objects, in the order in which it is looked at: the least sure first, and of those
       that are about equally sure, objects of one size together. There are vectors of whole
       pictures only, so objects that look alike are not brought together otherwise. See collect().
    2. People get them in pages. A share of each page comes by chance instead, and nobody is told
       which: the others were chosen because the model doubts, so they say nothing about how good
       it is on the whole. See next_page().
    3. Each decision is kept by itself: who, when, and right, wrong or which other class.
"""

import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import ColumnElement, and_, or_, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import learned, work
from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.geometry import bounds_of, to_polygon
from openannotate_server.labels import Kind, LabelSchema, ObjectClass
from openannotate_server.models import (
    Annotation,
    Dataset,
    FoundObject,
    Item,
    Project,
    Report,
    StorageConnection,
    Task,
    TaskState,
)
from openannotate_server.reports import Progress, computes
from openannotate_server.suggestions import somebody_works_on_it
from openannotate_server.tiles import around, tile_of

KINDS = {Kind.BBOX, Kind.POLYGON, Kind.MASK}
RIGHT, WRONG, OTHER = "right", "wrong", "other"
# One of so many objects on a page is there by chance.
_BY_CHANCE = 4
# For so long, nobody else gets what somebody has on the screen.
_HELD = timedelta(minutes=10)
_NEAR, _WIDE = 1.7, 4.0  # how much larger than the object a tile is, and the same when opened
_WIDE_SIDE = 960
_SMOOTH = 1 / 150  # of a tile: how far the outline of a mask may be off


def classes_of(schema: LabelSchema) -> list[ObjectClass]:
    """Return the classes whose objects can be looked at by themselves."""
    return [c for c in schema.classes if KINDS & {*c.kinds}]


# --- Collecting them ---------------------------------------------------------------------

# The last suggestions for every picture that nobody works on. People who label without seeing
# suggestions would measure nothing if these were decided already, so their pictures are left out:
# see is_blind in work.py, whose number this computes.
_OPEN = """
    SELECT DISTINCT ON (a.task_id) a.task_id, a.id
    FROM assignments a JOIN tasks t ON t.id = a.task_id JOIN items i ON i.id = t.item_id
    WHERE a.project_id = :project_id AND a.stage = 'suggest'
        AND coalesce(a.origin, '') <> ALL (:not_models)
        AND NOT coalesce(starts_with(a.origin, :learned), false)
        AND t.state = 'todo' AND t.gold IS NULL
        AND i.state = 'ready' AND i.width IS NOT NULL AND i.height IS NOT NULL
        AND ('x' || left(encode(sha256(uuid_send(t.id) || 'blind'), 'hex'), 8))::bit(32)::bigint
            % 100 >= :blind_percent
        AND NOT EXISTS (
            SELECT FROM assignments b
            WHERE b.task_id = t.id AND b.user_id IS NOT NULL AND b.state <> 'released'
        )
    ORDER BY a.task_id, a.id DESC
"""
# About how long the sides of an object are. The text of a mask grows with its width.
_SIDE = """
    CASE l.kind
        WHEN 'bbox' THEN sqrt((l.data ->> 'w')::float * (l.data ->> 'h')::float)
        WHEN 'mask' THEN length(l.data ->> 'counts') / 3.0
        ELSE (
            SELECT sqrt(
                (max(p[0]::float) - min(p[0]::float)) * (max(p[1]::float) - min(p[1]::float))
            )
            FROM jsonb_array_elements(l.data -> 'rings' -> 0) AS p
        )
    END
"""


async def collect(db: AsyncSession, project: Project) -> None:
    """Add what models found since the last time, and leave out what is not open any more.

    What somebody decided stays. The caller commits.
    """
    await db.execute(
        text("SELECT pg_advisory_xact_lock(hashtext(:name))"), {"name": f"objects {project.id}"}
    )
    kinds = [str(kind) for kind in KINDS]
    classes = classes_of((await work.checker_for(db, project)).schema)
    values = {
        "project_id": project.id,
        "not_models": [work.BY_AREA],
        "learned": learned.NAME,
        "blind_percent": work.workflow_of(project).blind_percent,
        "kinds": kinds,
        "classes": [c.id for c in classes],
    }
    await db.execute(
        text(f"""
            WITH open AS MATERIALIZED ({_OPEN}), gone AS (
                DELETE FROM found_objects f
                WHERE f.project_id = :project_id AND f.verdict IS NULL
                    AND NOT EXISTS (SELECT FROM open WHERE open.id = f.suggestion_id)
            )
            INSERT INTO found_objects (
                id, project_id, task_id, suggestion_id, label_id, class_id, kind, confidence,
                place, draw
            )
            SELECT gen_random_uuid(), :project_id, l.task_id, l.assignment_id, l.id, l.class_id,
                l.kind, l.confidence,
                floor(coalesce(l.confidence, 0) * 20) + s.side / (s.side + 200), random()
            FROM open JOIN annotations l ON l.assignment_id = open.id
            CROSS JOIN LATERAL (SELECT {_SIDE} AS side) AS s
            WHERE l.kind = ANY(:kinds) AND l.class_id = ANY(:classes) AND NOT EXISTS (
                SELECT FROM found_objects f
                WHERE f.project_id = :project_id AND f.verdict IS NULL AND f.suggestion_id = open.id
            )
            ON CONFLICT (task_id, label_id) DO NOTHING
        """),  # noqa: S608
        values,
    )


@computes("objects")
async def report(owner: Report, progress: Progress) -> dict[str, Any]:
    """Collect what models found, and count it."""
    async with session() as db:
        project = await db.get_one(Project, owner.project_id)
        await progress(0.1, "Collecting what models found")
        await collect(db, project)
        await db.commit()
        rows = await db.execute(
            text("""
                SELECT class_id, count(*) FILTER (WHERE verdict IS NULL) AS left,
                    count(*) FILTER (WHERE verdict = 'right') AS right,
                    count(*) FILTER (WHERE verdict = 'wrong') AS wrong,
                    count(*) FILTER (WHERE verdict = 'other') AS other
                FROM found_objects WHERE project_id = :project_id GROUP BY class_id
            """),
            {"project_id": project.id},
        )
        counts = {row.class_id: dict(row._mapping) for row in rows}
    return {"classes": counts}


# --- Looking at them ---------------------------------------------------------------------


@dataclass(frozen=True)
class Cut:
    """A part of a picture: where it lies in it, and the address of that part as a file."""

    box: tuple[int, int, int, int]
    url: str


@dataclass(frozen=True)
class Found:
    """An object to decide about."""

    id: uuid.UUID
    task_id: uuid.UUID
    name: str
    kind: str
    confidence: float | None
    rings: list[list[tuple[float, float]]]
    near: Cut
    wide: Cut


def _is_free(user_id: uuid.UUID) -> ColumnElement[bool]:
    """Match objects that are not decided, and that nobody else has on the screen."""
    return and_(
        FoundObject.verdict.is_(None),
        or_(
            FoundObject.held_until.is_(None),
            FoundObject.held_until < datetime.now(UTC),
            FoundObject.held_by == user_id,
        ),
    )


async def next_page(
    db: AsyncSession,
    project: Project,
    user_id: uuid.UUID,
    class_id: str,
    *,
    limit: int,
    side: int,
    besides: Sequence[uuid.UUID],
) -> list[Found]:
    """Return the next objects of a class to decide about. The caller commits.

    Args:
        db: A session.
        project: Its project.
        user_id: Who gets them.
        class_id: What the model called them.
        limit: How many, at most.
        side: The longer side of a tile in pixels of the screen.
        besides: Those that are on the screen already.
    """
    query = (
        select(FoundObject.id)
        .join(Task, Task.id == FoundObject.task_id)
        .where(
            FoundObject.project_id == project.id,
            FoundObject.class_id == class_id,
            _is_free(user_id),
            Task.state == TaskState.TODO,
            ~somebody_works_on_it(),
        )
        .with_for_update(of=FoundObject, skip_locked=True)
    )
    have = [*besides]
    by_chance = query.where(FoundObject.id.not_in(have)).order_by(FoundObject.draw)
    lucky = [*await db.scalars(by_chance.limit(limit // _BY_CHANCE))]
    in_order = query.where(FoundObject.id.not_in([*have, *lucky]))
    in_order = in_order.order_by(FoundObject.place, FoundObject.id)
    doubted = [*await db.scalars(in_order.limit(limit - len(lucky)))]
    # Spread evenly, so that a page somebody leaves halfway has them too. In their own order, as
    # what was drawn counts up to the first one that is not decided, see measure().
    every = (len(lucky) + len(doubted)) / max(len(lucky), 1)
    chosen = list(doubted)
    for n, one in enumerate(lucky):
        chosen.insert(round((n + 0.5) * every), one)
    held = update(FoundObject).where(FoundObject.id.in_(chosen))
    await db.execute(
        held.values(held_by=user_id, held_until=datetime.now(UTC) + _HELD),
        execution_options={"synchronize_session": False},
    )
    rows = await db.execute(
        select(FoundObject, Annotation, Item, StorageConnection)
        .join(
            Annotation,
            and_(
                Annotation.assignment_id == FoundObject.suggestion_id,
                Annotation.id == FoundObject.label_id,
            ),
        )
        .join(Task, Task.id == FoundObject.task_id)
        .join(Item, Item.id == Task.item_id)
        .join(Dataset, Dataset.id == Item.dataset_id)
        .outerjoin(StorageConnection, StorageConnection.id == Dataset.connection_id)
        .where(FoundObject.id.in_(chosen))
    )
    shown = {row[0].id: _found(*row, side) for row in rows}
    return [shown[i] for i in chosen if i in shown]


def _found(
    row: FoundObject,
    label: Annotation,
    item: Item,
    connection: StorageConnection | None,
    side: int,
) -> Found:
    assert item.width and item.height
    bounds, size = bounds_of(label.kind, label.data), (item.width, item.height)
    near, wide = around(bounds, size, _NEAR), around(bounds, size, _WIDE)
    shape = to_polygon(label.kind, label.data, tolerance=max(near[2:]) * _SMOOTH)
    return Found(
        id=row.id,
        task_id=row.task_id,
        name=item.key,
        kind=label.kind,
        confidence=row.confidence,
        rings=[[(round(x, 1), round(y, 1)) for x, y in ring] for ring in shape["rings"]],
        near=Cut(near, tile_of(item, connection, near, side).link()),
        wide=Cut(wide, tile_of(item, connection, wide, _WIDE_SIDE).link()),
    )


# --- Deciding ----------------------------------------------------------------------------


async def decide(
    db: AsyncSession,
    project: Project,
    user_id: uuid.UUID,
    ids: Sequence[uuid.UUID],
    verdict: str | None,
    became: str | None = None,
) -> list[uuid.UUID]:
    """Keep what somebody says about objects, and return those they are too late for.

    Args:
        db: The caller commits.
        project: Their project.
        user_id: Who decides.
        ids: The objects.
        verdict: right, wrong, other for another class, or None to take back what was said.
        became: The other class.
    """
    schema = (await work.checker_for(db, project)).schema
    new = next((c for c in classes_of(schema) if c.id == became), None)
    if (verdict == OTHER) != (new is not None):
        raise Problem(422, "invalid", "class_id: choose one of the classes of this project")
    asked = select(FoundObject.task_id).where(
        FoundObject.id.in_(ids), FoundObject.project_id == project.id
    )
    await work.lock_tasks(db, (await db.scalars(asked.distinct())).all())
    rows = await db.scalars(
        text("""
            UPDATE found_objects f SET
                verdict = :verdict, became = :became, data = l.data,
                decided_by = :decided_by, decided_at = :decided_at
            FROM annotations l
            WHERE f.id = ANY(:ids) AND f.project_id = :project_id
                AND l.assignment_id = f.suggestion_id AND l.id = f.label_id
            RETURNING f.id
        """),
        {
            "ids": list(ids),
            "project_id": project.id,
            "verdict": verdict,
            "became": became,
            "decided_by": user_id if verdict else None,
            "decided_at": datetime.now(UTC) if verdict else None,
        },
    )
    done = {*rows}
    return [i for i in ids if i not in done]
